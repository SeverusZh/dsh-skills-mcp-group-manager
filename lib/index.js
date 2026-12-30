/**
 * dsh-mcp-skill-manager — host half.
 *
 * A bundle plugin (installed via `dsh plugin --profile <p> add <path>`; the
 * cordis.patch.yml row mounts it into the host composition). It provides:
 *
 *  1. State model & persistence — a plugin-owned state file
 *     (`<harness home>/mcp-skill-manager/state.json`, atomic write; the
 *     directory is removed together with the plugin via the package's
 *     `postuninstall` script). State: skill groups (id/name/enabled/skills),
 *     per-session group overrides (sessions[sessionId].enabledGroupIds;
 *     absent = follow the global enabled-group union, agent.id === sessionId)
 *     and MCP server entries (serverName/transport/command|url/enabled/
 *     addedByUser).
 *  2. Skill-catalog filtering — a per-agent shadow skill provider
 *     (`skill-manager-filter`) registered on `agent.ctx` at `agent/created`.
 *     Its list() returns the FULL global catalog with the invocation of
 *     skills outside the session's enabled set (override ?? global union)
 *     rewritten to
 *     { modelInvocable: false, userInvocable: false }; the registry merges by
 *     skill name with the nearest layer winning, so disabled skills are
 *     removed from the model catalog and the `skill` tool refuses them.
 *  3. MCP enumeration & toggling — profile servers are enumerated from
 *     loader entries and disabled via per-agent `tools.restrict({ deny })`
 *     (exact live names only, re-applied on tools/change); user-added
 *     servers are dynamically mounted/unmounted via `ctx.plugin` with the
 *     real `@deepseek-ai/dsh-mcp-client` plugin.
 *  4. The 15 `manager_*` tools in the shared tools registry.
 *  5. The RPC surface for the browser half. NOTE: `harness.handle`/`host.call`
 *     exist only for sandboxed dynamic plugins; a bundle plugin exposes JSON
 *     methods over the web server instead. The same method names from the
 *     plan are served as a single POST route
 *     `/plugins/dsh-skills-mcp-group-manager/rpc` with body { method, args } →
 *     { ok, value } | { ok: false, error, code, fields? }.
 *
 * Lifecycle: every side effect is fiber-scoped or explicitly disposed
 * (store writes, tools.register, skills.registerProvider, webServer
 * routes, ctx.on listeners, ctx.plugin fibers, restrict disposers). No live
 * data is ever serialized: only scalar fields are extracted into fresh JSON.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { McpError, errorEnvelope } from './errors.js';
import {
  addSkillsToGroup,
  connectorImportDraft,
  denyNamesForDisabled,
  enabledSkillNamesFor,
  groupById,
  isValidServerName,
  mcpClientConfig,
  mcpServerByName,
  receivedField,
  removeSkillsFromGroup,
  sessionSelection,
  snapshotState,
  toolsOfServer,
  validateMcpServerInput,
} from './state.js';
import { createStateStore, normalizeState } from './store.js';
import {
  findLoaderEntry,
  nextMountEntryId,
  removeOwnedLoaderEntry,
  waitForLoaderEntryReady,
} from './mcp-lifecycle.js';

export const name = 'mcp-skill-manager';
export const inject = ['skills', 'tools', 'agents', 'loader'];

/** Unique shadow provider name; the registry merges by skill name, not provider name. */
const SHADOW_PROVIDER_NAME = 'skill-manager-filter';
/** Loader entry name of the MCP client plugin. */
const MCP_PLUGIN_NAME = '@deepseek-ai/dsh-mcp-client';
/** Web-server service key candidates, newest first. */
const WEB_SERVER_KEYS = ['webServer', 'httpServer'];
/** Base path of the browser-half RPC route. */
const RPC_PATH = '/plugins/dsh-skills-mcp-group-manager/rpc';
/** Max RPC request body bytes. */
const MAX_RPC_BODY_BYTES = 64 * 1024;

/** True for a plain non-array object. */
function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Deep-copy a JSON value with object keys sorted for stable equality. */
function sortRecordKeys(value) {
  if (Array.isArray(value)) return value.map(sortRecordKeys);
  if (!isPlainRecord(value)) return value;
  const sorted = {};
  for (const key of Object.keys(value).sort()) sorted[key] = sortRecordKeys(value[key]);
  return sorted;
}

/** The credential reference prefix the official Connectors service assigns. */
function connectorCredentialRef(serverName, field) {
  return `MCP_${serverName}_${field}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
}

/** The official row config the host produces for an import draft (entryFromDraft with auth none). */
function canonicalExpectedRaw(draft) {
  if (draft.transport === 'stdio') {
    const env = {};
    for (const row of draft.env ?? []) {
      const key = String(row.key).trim();
      if (row.secret) env[key] = `\${credential:${row.ref ?? connectorCredentialRef(draft.name, `ENV_${key}`)}}`;
      else env[key] = String(row.value ?? '');
    }
    const cwd = String(draft.cwd ?? '').trim();
    const entry = {
      serverName: draft.name,
      transport: 'stdio',
      command: String(draft.command ?? '').trim(),
      args: (draft.args ?? []).map((arg) => String(arg).trim()).filter((arg) => arg !== ''),
      env,
    };
    if (cwd !== '') entry.cwd = cwd;
    return sortRecordKeys(entry);
  }
  const headers = {};
  for (const row of draft.headers ?? []) {
    const key = String(row.key).trim();
    if (row.secret) headers[key] = `\${credential:${row.ref ?? connectorCredentialRef(draft.name, `HEADER_${key}`)}}`;
    else headers[key] = String(row.value ?? '');
  }
  return sortRecordKeys({
    serverName: draft.name,
    transport: 'streamable-http',
    url: String(draft.url ?? '').trim(),
    headers,
  });
}

/** Canonical copy of an official row raw config, or null when it carries unprovable fields. */
function canonicalActualRaw(raw) {
  if (!isPlainRecord(raw) || typeof raw.serverName !== 'string' || raw.serverName === '') return null;
  const keys = Object.keys(raw);
  if (raw.transport === 'stdio') {
    const allowed = new Set(['serverName', 'transport', 'command', 'args', 'env', 'cwd']);
    if (keys.some((key) => !allowed.has(key))) return null;
    if (typeof raw.command !== 'string' || !Array.isArray(raw.args) || !raw.args.every((arg) => typeof arg === 'string')) return null;
    if (!isPlainRecord(raw.env) || !Object.values(raw.env).every((value) => typeof value === 'string')) return null;
    if ('cwd' in raw && (typeof raw.cwd !== 'string' || raw.cwd === '')) return null;
    const entry = {
      serverName: raw.serverName,
      transport: 'stdio',
      command: raw.command,
      args: [...raw.args],
      env: raw.env,
    };
    if ('cwd' in raw) entry.cwd = raw.cwd;
    return sortRecordKeys(entry);
  }
  if (raw.transport === 'streamable-http') {
    const allowed = new Set(['serverName', 'transport', 'url', 'headers']);
    if (keys.some((key) => !allowed.has(key))) return null;
    if (typeof raw.url !== 'string' || !isPlainRecord(raw.headers) || !Object.values(raw.headers).every((value) => typeof value === 'string')) return null;
    return sortRecordKeys({
      serverName: raw.serverName,
      transport: 'streamable-http',
      url: raw.url,
      headers: raw.headers,
    });
  }
  return null;
}

/** Strict ownership proof for the official row this import created. */
function isExactOwnedOfficialRow(row, { serverName, expectedRaw, expectedState }) {
  if (!isPlainRecord(row)) return false;
  if (row.id !== `mcp-server-${serverName}`) return false;
  if (row.inherited !== false) return false;
  if (row.name !== serverName) return false;
  if (row.state !== expectedState) return false;
  const actual = canonicalActualRaw(row.raw);
  if (actual === null) return false;
  return isDeepStrictEqual(actual, expectedRaw);
}

const SERVER_ROW = '@deepseek-ai/dsh-mcp-manager/server';
const CONDITIONAL_EDITOR_METHODS = ['exclusive', 'synchronize', 'commit', 'configuration', 'entries'];
function canConditionalEditor(editor) {
  return editor !== undefined && editor !== null
    && CONDITIONAL_EDITOR_METHODS.every((method) => typeof editor[method] === 'function');
}
class OwnershipMismatch extends Error {
  constructor(message = 'official connector row ownership does not match') {
    super(message);
    this.name = 'OwnershipMismatch';
  }
}
function editableOfficialRaw(config) {
  if (!isPlainRecord(config) || typeof config.serverName !== 'string') return undefined;
  if (config.transport !== 'stdio' && config.transport !== 'streamable-http') return undefined;
  const holdsExpression = (value) => {
    if (Array.isArray(value)) return value.some(holdsExpression);
    if (!isPlainRecord(value)) return false;
    return typeof value.__jsExpr === 'string' || Object.values(value).some(holdsExpression);
  };
  return holdsExpression(config) ? undefined : config;
}
function officialEntryRefs(raw) {
  if (!isPlainRecord(raw)) return [];
  const values = [
    raw.url, ...Object.values(isPlainRecord(raw.headers) ? raw.headers : {}), raw.command,
    ...(Array.isArray(raw.args) ? raw.args : []), ...Object.values(isPlainRecord(raw.env) ? raw.env : {}), raw.cwd,
  ];
  const refs = new Set();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    for (const match of value.matchAll(/\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/g)) refs.add(match[1]);
  }
  return [...refs];
}
const YAML_NODE_TYPE = Symbol.for('yaml.node.type');
const YAML_MAP = Symbol.for('yaml.map');
const YAML_SEQ = Symbol.for('yaml.seq');
const YAML_SCALAR = Symbol.for('yaml.scalar');
const YAML_ALIAS = Symbol.for('yaml.alias');
const yamlNodeKind = (node) => (node !== null && typeof node === 'object' ? node[YAML_NODE_TYPE] : undefined);
const isYamlValue = (node) => [YAML_MAP, YAML_SEQ, YAML_SCALAR, YAML_ALIAS].includes(yamlNodeKind(node));
/** Remove the profile patch item of one inserted row, mirroring ConfigEditor.remove(). */
function removeRowFromPatchDocument(document, items, id) {
  const deleteItem = (index) => {
    const [item] = items.items.splice(index, 1);
    const comment = isYamlValue(item) && item.commentBefore;
    if (!comment) return;
    const next = items.items[index];
    if (isYamlValue(next)) next.commentBefore = next.commentBefore ? `${comment}\n${next.commentBefore}` : comment;
    else if (items.items.length === 0) items.commentBefore = comment;
    else document.comment = document.comment ? `${comment}\n${document.comment}` : comment;
  };
  let inserted = false;
  for (let index = items.items.length - 1; index >= 0; index -= 1) {
    const item = items.items[index];
    const list = yamlNodeKind(item) === YAML_MAP ? item.get('insert') : undefined;
    if (yamlNodeKind(list) === YAML_SEQ) {
      const position = list.items.findIndex((row) => yamlNodeKind(row) === YAML_MAP && row.get('id') === id);
      if (position < 0) continue;
      inserted = true;
      list.items.splice(position, 1);
      if (list.items.length === 0) deleteItem(index);
    } else if (yamlNodeKind(item) === YAML_MAP && item.get('id') === id) {
      deleteItem(index);
    }
  }
  if (!inserted) throw new Error(`Configuration entry "${id}" is not a row this profile adds`);
}
/** Override entries (no insert) that target one row id in a YAML patch document. */
function rowOverrideItems(items, rowId) {
  return (Array.isArray(items?.items) ? items.items : []).filter((item) => (
    yamlNodeKind(item) === YAML_MAP && !item.has('insert') && item.get('id') === rowId
  ));
}
/** Plain override patches for one row from the host PatchOptions list or the test snapshot. */
function plainRowOverrides(beforePatches, rowId) {
  const patches = Array.isArray(beforePatches)
    ? beforePatches
    : Array.isArray(beforePatches?.overrides) ? beforePatches.overrides : [];
  return patches.filter((patch) => isPlainRecord(patch) && patch.id === rowId && patch.insert === undefined);
}
/** Ownership predicate for plain overrides: enabled rows allow none; disabled rows allow exactly our disabled:true. */
function checkPlainRowOverrides(beforePatches, rowId, expectedState) {
  const overrides = plainRowOverrides(beforePatches, rowId);
  if (expectedState === 'on') {
    if (overrides.length !== 0) throw new OwnershipMismatch('official connector row has external overrides');
    return;
  }
  if (overrides.length !== 1) throw new OwnershipMismatch('official connector row disabled override is missing or duplicated');
  const keys = Object.keys(overrides[0]).sort();
  if (!isDeepStrictEqual(keys, ['disabled', 'id']) || overrides[0].disabled !== true) {
    throw new OwnershipMismatch('official connector row disabled override is not owned by this import');
  }
}
function yamlNodeToPlain(node) {
  if (node === null || typeof node !== 'object') return node;
  if (typeof node.toJSON === 'function') return node.toJSON();
  const kind = yamlNodeKind(node);
  if (kind === YAML_SEQ) return Array.isArray(node.items) ? node.items.map(yamlNodeToPlain) : [];
  if (kind === YAML_MAP) {
    const out = {};
    for (const pair of node.items ?? []) {
      const key = pair?.key !== null && typeof pair?.key === 'object' ? pair.key.value : pair?.key;
      out[String(key)] = yamlNodeToPlain(pair?.value);
    }
    return out;
  }
  return kind === YAML_SCALAR ? node.value : undefined;
}
/** Recheck an owned row in the freshly parsed patch document right before commit writes it. */
function verifyPatchDocument(_document, items, { rowId, expectedRaw }, mode) {
  const rows = [];
  for (const item of Array.isArray(items?.items) ? items.items : []) {
    if (yamlNodeKind(item) !== YAML_MAP) continue;
    const insert = item.get('insert');
    if (yamlNodeKind(insert) !== YAML_SEQ || !Array.isArray(insert.items)) continue;
    for (const row of insert.items) {
      if (yamlNodeKind(row) === YAML_MAP && row.get('id') === rowId) rows.push(row);
    }
  }
  if (rows.length !== 1) throw new OwnershipMismatch('official row insert is missing or duplicated');
  const row = rows[0];
  if (row.get('name') !== SERVER_ROW) throw new OwnershipMismatch('official row module name changed');
  const canonical = canonicalActualRaw(yamlNodeToPlain(row.get('config')));
  if (canonical === null || !isDeepStrictEqual(canonical, expectedRaw)) throw new OwnershipMismatch('official row config changed before commit');
  const overrides = rowOverrideItems(items, rowId);
  if (mode === 'remove-on' || mode === 'disable-on') { if (overrides.length !== 0) throw new OwnershipMismatch('official row has external overrides'); return; }
  if (mode !== 'remove-off' && mode !== 'verify-off') throw new Error(`unknown patch predicate mode "${mode}"`);
  if (overrides.length !== 1) throw new OwnershipMismatch('official row disabled override is missing or duplicated');
  let plain;
  try { plain = yamlNodeToPlain(overrides[0]); } catch { plain = undefined; }
  const keys = isPlainRecord(plain) ? Object.keys(plain).sort() : [];
  if (!isPlainRecord(plain) || !isDeepStrictEqual(keys, ['disabled', 'id']) || plain.id !== rowId || plain.disabled !== true) {
    throw new OwnershipMismatch('official row disabled override is not owned by this import');
  }
}
/**
 * Host half plugin.
 * @param ctx - plugin context (injects skills/tools/agents/loader).
 * @param config - unused today; reserved for future composition options.
 *
 * MUST stay synchronous: Cordis treats a prototype-bearing function as a
 * constructor and ignores its returned promise, so an async apply would
 * turn any post-await throw into an unhandled rejection that crashes the
 * whole dsh process (observed as the service crash-restart "flicker").
 */
export function apply(ctx, _config = {}) {
  // ── 1) state model & persistence ─────────────────────────────────────────
  // Plugin-owned state file (NOT settings.yaml): `<harness home>/
  // mcp-skill-manager/state.json`, removed on uninstall via postuninstall.
  const store = createStateStore({ dshHome: process.env.DSH_HOME, logger: ctx.logger });
  store.claimGeneration();
  store.loadSync();
  const loader = ctx.loader;
  const logger = ctx.logger;
  const generationSignal = store.signal;

  // Per-apply runtime bookkeeping (all plain data, no live objects).
  /** agent.id -> { control, dispose } of the shadow provider registration. */
  const shadowControls = new Map();
  /** agent.id -> disposer of the current tools.restrict({ deny }) layer. */
  const restrictDisposers = new Map();
  /** agent.id set while applyMcpRestrictions is running for that agent. */
  const applyingRestrictions = new Set();
  /** serverName -> mounted loader entry id (user-added servers only, ready entries). */
  const mountedMcp = new Map();
  /** serverName -> this generation's owned mount record. */
  const ownedMounts = new Map();
  /** True once plugin unload begins; late mount results are removed. */
  let disposed = false;

  function isCurrentGeneration() {
    return !disposed && store.isCurrent();
  }

  // ── 1b) import journal (best-effort crash reconciliation) ────────────────
  const journalFile = join(store.dir, 'import-journal.json');
  let journalTail = Promise.resolve();
  const queueJournal = (task) => {
    const run = journalTail.then(task, task);
    journalTail = run.then(() => undefined, () => undefined);
    return run;
  };
  async function readJournal() {
    try {
      const parsed = JSON.parse(await readFile(journalFile, 'utf8'));
      return Array.isArray(parsed?.records) ? parsed.records : [];
    } catch (error) {
      if (error?.code !== 'ENOENT') logger.warn(`mcp-skill-manager: import journal unreadable (${journalFile}): ${String(error)}`);
      return [];
    }
  }
  async function updateJournal(task, label) {
    try {
      await queueJournal(async () => {
        const records = await readJournal();
        const next = task(records);
        if (next === records) return;
        await mkdir(store.dir, { recursive: true, mode: 0o700 });
        const tmp = join(store.dir, `.import-journal.${process.pid}.${randomUUID()}.tmp`);
        try {
          await writeFile(tmp, JSON.stringify({ version: 1, records: next }, null, 2), { encoding: 'utf8', mode: 0o600 });
          await rename(tmp, journalFile);
        } catch (error) {
          await unlink(tmp).catch(() => {});
          throw error;
        }
      });
    } catch (error) {
      logger.warn(`mcp-skill-manager: import journal ${label} failed: ${String(error)}`);
    }
  }
  const journalPut = (record, label) => updateJournal((records) => records.filter((item) => item?.attemptId !== record.attemptId).concat(record), label);
  const journalRemove = (attemptId) => (typeof attemptId !== 'string' ? Promise.resolve() : updateJournal((records) => {
    const next = records.filter((item) => item?.attemptId !== attemptId);
    return next.length === records.length ? records : next;
  }, 'cleanup'));
  /**
   * Read the state file this process last loaded or committed into.
   * Other writers load and commit through separate file copies, so a recovery
   * must trust the current file rather than the copy this process loaded at boot.
   */
  async function readStateFile() {
    try {
      return normalizeState(JSON.parse(await readFile(store.file, 'utf8')));
    } catch (error) {
      if (error?.code !== 'ENOENT') logger.warn(`mcp-skill-manager: state file unreadable during import recovery (${store.file}): ${String(error)}`);
      const known = store.get();
      return { groups: known?.groups ?? [], mcp: known?.mcp ?? [], sessions: known?.sessions ?? {} };
    }
  }
  function sameAttempt(record, label) {
    return String(record?.attemptId ?? '') === String(label?.attemptId ?? '')
      && String(record?.phase ?? '') === String(label?.phase ?? '')
      && String(record?.updatedAt ?? '') === String(label?.updatedAt ?? '')
      && String(record?.rowId ?? '') === String(label?.rowId ?? '');
  }
  async function recoverJournal(editor) {
    const records = await queueJournal(readJournal);
    for (const record of records) {
      if (!isCurrentGeneration()) return;
      const valid = isPlainRecord(record) && typeof record.attemptId === 'string' && typeof record.serverName === 'string' && typeof record.rowId === 'string' && typeof record.phase === 'string' && isPlainRecord(record.expectedRaw);
      if (!valid || (record.phase !== 'official-created' && record.phase !== 'official-off')) { await journalRemove(record?.attemptId); continue; }
      const latest = mcpServerByName(store.get(), record.serverName);
      if (!journalSourceMatches(record, latest)) { await journalRemove(record.attemptId); continue; }
      const snapshot = { ...record };
      let outcome;
      try {
        await editor.exclusive(async () => {
          const live = (await queueJournal(readJournal)).find((candidate) => sameAttempt(candidate, snapshot));
          if (live === undefined) { outcome = { kind: 'abandoned' }; return; }
          const current = mcpServerByName(await queueJournal(readStateFile), snapshot.serverName);
          if (!journalSourceMatches(snapshot, current)) { outcome = { kind: 'source-gone' }; return; }
          const result = await removeOwnedRowInLock(editor, {
            rowId: snapshot.rowId, serverName: snapshot.serverName, expectedRaw: snapshot.expectedRaw, expectedState: snapshot.phase === 'official-off' ? 'off' : 'on',
            preexistingRefs: snapshot.preexistingRefs,
          });
          outcome = { kind: 'removed', refsToRelease: result.refsToRelease ?? [] };
        });
      } catch (error) {
        outcome = error instanceof OwnershipMismatch ? { kind: 'preserved-conflict', reason: error.message } : { kind: 'failed', error };
      }
      if (outcome.kind === 'failed') {
        logger.warn(`mcp-skill-manager: import recovery for "${record.serverName}" failed: ${String(outcome.error)}`);
        continue;
      }
      if (outcome.kind === 'abandoned') continue;
      if (outcome.kind === 'source-gone') { await journalRemove(record.attemptId); continue; }
      if (outcome.kind === 'preserved-conflict') logger.warn(`mcp-skill-manager: import recovery preserved changed row "${record.rowId}"`);
      await journalRemove(record.attemptId);
      await releaseCredentialRefs(outcome.refsToRelease, record.preexistingRefs);
      if (outcome.kind === 'removed' && isCurrentGeneration()) {
        const current = mcpServerByName(store.get(), record.serverName);
        if (current?.enabled && journalSourceMatches(record, current)) await mountMcpServer(current).catch(() => {});
      }
    }
  }
  function scheduleJournalRecovery() {
    if (disposed) return;
    setImmediate(() => { void (async () => {
      if (disposed || !isCurrentGeneration()) return;
      const records = await queueJournal(readJournal); const editor = ctx.get('configEditor');
      if (records.length > 0 && canConditionalEditor(editor)) await recoverJournal(editor);
    })().catch((error) => logger.warn(`mcp-skill-manager: import recovery failed: ${String(error)}`)); });
  }
  // ── 2) skill-catalog filtering ──────────────────────────────────────────
  function applyAgentFilter(agent) {
    if (!isCurrentGeneration()) return;
    if (shadowControls.has(agent.id)) return;
    // IMPORTANT: use agent.ctx.get('skills') — NOT agent.ctx.skills. In the
    // running process the agent ctx's inject map lacks 'skills', so the
    // property access throws the Cordis Guard error ("cannot get property
    // skills without inject") and crashes the plugin tree at boot when
    // sessions are restored; get() resolves the service directly.
    const skills = agent.ctx.get('skills');
    if (skills === undefined) return;
    let controlRef;
    const dispose = skills.registerProvider((control) => {
      controlRef = control; // factory runs synchronously; captured for invalidate()
      // Re-entrancy guard: this provider's own list() must read the agent's
      // view to see agent-plane skills (user-dsh/project providers live in
      // the agent layer, NOT the global layer — alpha.4 layer split). Reading
      // that view re-enters this list() through the registry; the re-entrant
      // call yields NO candidates so the enclosing call can enumerate the raw
      // catalog (the registry overwrites the intermediate cached layer with
      // this provider's filtered output once the outer call completes).
      let catalogInFlight = false;
      return {
        name: SHADOW_PROVIDER_NAME,
        async list(options) {
          if (catalogInFlight) return [];
          catalogInFlight = true;
          try {
            // Union of the global view (bundled providers) and this agent's
            // raw view (global + agent-plane providers, shadow stripped). This
            // is exactly the catalog the agent sees, so the group allowlist
            // can suppress agent-plane skills too — the pre-alpha.4 shadow
            // only ever saw the global layer and silently stopped filtering
            // user-dsh skills.
            const byName = new Map();
            const globalNames = new Set();
            for (const skill of await ctx.skills.list({ cwd: options.cwd, signal: options.signal })) {
              globalNames.add(skill.name);
              byName.set(skill.name, skill);
            }
            const raw = await skills.list({ cwd: options.cwd, signal: options.signal, scope: agent });
            for (const skill of raw) {
              if (!byName.has(skill.name)) byName.set(skill.name, skill);
            }
            const enabled = enabledSkillNamesFor(store.get(), agent.id);
            const out = [];
            for (const [name, skill] of byName) {
              if (enabled.has(name)) {
                // Enabled GLOBAL skills keep today's shadow emission (the
                // provider field survives; body loading still resolves through
                // the host view). Enabled agent-plane skills are left to their
                // filesystem provider: emitting them would shadow the real
                // candidate's get(), which cannot resolve agent-plane bodies.
                if (!globalNames.has(name)) continue;
              }
              out.push({
                name,
                description: skill.description,
                ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
                invocation: enabled.has(name)
                  ? skill.invocation
                  : { modelInvocable: false, userInvocable: false },
                source: skill.source,
                provider: SHADOW_PROVIDER_NAME, // must equal this provider's name
                ...(skill.resourceBase === undefined ? {} : { resourceBase: skill.resourceBase }),
                rank: 0, // sole shadow candidate for every name in this layer
                locator: name, // opaque handle, passed back to get()
              });
            }
            return out;
          } finally {
            catalogInFlight = false;
          }
        },
        async get(candidate, options) {
          // Delegate body loading to the global view (resolves to the real
          // filesystem provider's candidate). Disabled skills never reach
          // get(): dsh-tool-skill's isModelInvocable gate refuses them after
          // list().
          return ctx.skills.get(candidate.name, { cwd: options.cwd, signal: options.signal });
        },
      };
    });
    shadowControls.set(agent.id, { control: controlRef, dispose });
  }

  function refreshSkillCatalogs() {
    for (const { control } of shadowControls.values()) control.invalidate();
  }

  /** Invalidate only the catalog of the agent whose session changed. */
  function refreshSkillCatalogFor(sessionId) {
    shadowControls.get(sessionId)?.control.invalidate();
  }

  // ── 3) MCP restrict (profile servers) ────────────────────────────────────
  // IMPORTANT: applying a restriction emits `tools/change`, and our
  // `tools/change` listener re-runs this function. Unconditionally swapping
  // the restriction layer would therefore loop forever (restrict → change →
  // restrict → …) and churn the tool registry, which flickered the whole UI.
  // We only swap when the deny set actually changed.
  /**
   * Every live tool definition in the unscoped registry view. Restrictions
   * are scope filters, so this view still lists the MCP tools an agent-scope
   * deny hides; reading the filtered view would compute an empty deny set and
   * then wrongly lift the restriction on the next `tools/change`.
   * @returns the definitions, or undefined while the root is unavailable.
   */
  function liveToolDefinitions() {
    try {
      return ctx.tools.getAll();
    } catch (error) {
      logger.warn(
        '[mcp-skill-manager] live tool definitions unavailable: ' +
          (error instanceof Error ? error.message : String(error)),
      );
      return undefined;
    }
  }

  function applyMcpRestrictions(agent) {
    // Reentrancy guard: `tools.restrict()` emits `tools/change` SYNCHRONOUSLY
    // (ScopedLayers.effect notifies right after the layer mutation), and the
    // disposer of a previous restriction does the same on teardown. Our
    // `tools/change` listener re-runs this function, so without the guard the
    // reentrant call sees no current restriction (the map entry is only
    // written after restrict() returns), recomputes the same deny set, and
    // calls restrict() again — an unbounded synchronous recursion that
    // stack-overflows and wedges the whole dsh process (observed as the
    // manager freezing when an MCP server with live tools is disabled).
    if (applyingRestrictions.has(agent.id)) return;
    applyingRestrictions.add(agent.id);
    try {
      const live = liveToolDefinitions();
      // A root swap leaves the previous restriction in place; recomputing
      // from an empty view would widen the agent's tool surface.
      if (live === undefined) return;
      const deny = denyNamesForDisabled(store.get(), live);
      const current = restrictDisposers.get(agent.id);
      if (current !== undefined && current.deny.join('\u0000') === deny.join('\u0000')) {
        return; // unchanged — do not touch the registry, do not emit tools/change
      }
      if (current !== undefined) {
        // Remove BEFORE disposing: the disposer emits tools/change, and the
        // reentrant listener call must not see a stale entry (it would
        // dispose again and re-emit — the same unbounded loop).
        restrictDisposers.delete(agent.id);
        current.disposer();
      }
      if (deny.length === 0) return;
      const tools = agent.ctx.get('tools');
      if (tools === undefined) return;
      const disposer = tools.restrict({ deny });
      restrictDisposers.set(agent.id, { deny, disposer });
    } finally {
      applyingRestrictions.delete(agent.id);
    }
  }

  function applyMcpRestrictionsToAll() {
    if (!isCurrentGeneration()) return;
    for (const agent of ctx.agents.list()) applyMcpRestrictions(agent);
  }

  // ── 4) MCP dynamic mount (user-added servers) ───────────────────────────
  // User-added servers are mounted as loader entries named
  // '@deepseek-ai/dsh-mcp-client' (resolved from the global dsh install,
  // exactly like profile-configured rows) — the host half never imports the
  // mcp-client package, keeping `dsh plugin add` a single-command install.
  const MCP_ENTRY_PREFIX = 'msm-mcp-';

  function profileServerConfig(serverName) {
    for (const entry of loader.entries()) {
      if (entry.options.name !== MCP_PLUGIN_NAME) continue;
      if (String(entry.options.id ?? '').startsWith(MCP_ENTRY_PREFIX)) continue; // our own dynamic mounts
      if (entry.options.config?.serverName === serverName) return entry.options.config;
    }
    return undefined;
  }

  function isProfileServer(serverName) {
    return profileServerConfig(serverName) !== undefined;
  }

  function isEntryLive(record) {
    if (record === undefined || record.state !== 'ready') return false;
    const entry = findLoaderEntry(loader, record.entryId);
    if (entry === undefined || entry.disabled) return false;
    const fiber = entry.fiber;
    if (fiber !== undefined && fiber !== null && fiber.state !== undefined && fiber.state !== 2) return false;
    return true;
  }

  async function cleanupOwnedRecord(record, waitForTeardown) {
    if (findLoaderEntry(loader, record.entryId) === undefined) return;
    try {
      await removeOwnedLoaderEntry(loader, record.entryId, { logger, waitForTeardown });
    } catch (error) {
      record.cleanupError = error;
      logger.warn(`mcp-skill-manager: unload of "${record.serverName}" failed (${record.entryId}): ${String(error)}`);
    }
  }

  function mountMcpServer(server) {
    if (!isCurrentGeneration()) return Promise.resolve();
    const serverName = server.serverName;
    const existing = ownedMounts.get(serverName);
    if (existing !== undefined) {
      if (existing.state === 'ready' || (existing.state === 'mounting' && !existing.cancelled)) return existing.promise;
      if (existing.state === 'removing') {
        return existing.promise.then(
          () => (isCurrentGeneration() ? mountMcpServer(server) : undefined),
          () => undefined,
        );
      }
    }
    const entryId = nextMountEntryId(serverName);
    const record = {
      entryId,
      serverName,
      state: 'mounting',
      cancelled: false,
      cleanupError: undefined,
      removal: undefined,
      promise: undefined,
    };
    const operation = (async () => {
      try {
        if (!isCurrentGeneration()) return;
        const latest = mcpServerByName(store.get(), serverName);
        if (latest === undefined || !latest.addedByUser || !latest.enabled) return;
        if (isProfileServer(serverName)) {
          logger.warn(`mcp-skill-manager: "${serverName}" is already a profile-configured server; not mounting a duplicate`);
          return;
        }
        let createResult;
        try {
          createResult = loader.create({ id: entryId, name: MCP_PLUGIN_NAME, config: mcpClientConfig(latest) });
        } catch (error) {
          createResult = Promise.reject(error);
        }
        await createResult;
        if (!isCurrentGeneration() || record.cancelled) {
          await cleanupOwnedRecord(record, false);
          return;
        }
        try {
          await waitForLoaderEntryReady(loader, entryId, { signal: generationSignal });
        } catch (error) {
          if (!isCurrentGeneration() || record.cancelled) {
            await cleanupOwnedRecord(record, false);
            return;
          }
          logger.warn(`mcp-skill-manager: mount of "${serverName}" failed: ${String(error)}`);
          await cleanupOwnedRecord(record, true);
          return;
        }
        if (!isCurrentGeneration() || record.cancelled) {
          await cleanupOwnedRecord(record, false);
          return;
        }
        const current = mcpServerByName(store.get(), serverName);
        if (current === undefined || !current.addedByUser || !current.enabled) {
          await cleanupOwnedRecord(record, false);
          return;
        }
        record.state = 'ready';
        mountedMcp.set(serverName, entryId);
      } catch (error) {
        logger.warn(`mcp-skill-manager: mount of "${serverName}" failed: ${String(error)}`);
        if (!isCurrentGeneration() || record.cancelled) {
          await cleanupOwnedRecord(record, false);
          return;
        }
        await cleanupOwnedRecord(record, false);
      } finally {
        if (ownedMounts.get(serverName) === record && record.state !== 'ready') {
          ownedMounts.delete(serverName);
        }
      }
    })();
    record.promise = operation;
    ownedMounts.set(serverName, record);
    return operation;
  }

  function unmountMcpServer(serverName) {
    const record = ownedMounts.get(serverName);
    if (record === undefined) return Promise.resolve({ ok: true });
    if (record.state === 'mounting') {
      record.cancelled = true;
      if (ownedMounts.get(serverName) === record) ownedMounts.delete(serverName);
      return Promise.resolve({ ok: true });
    }
    if (record.state === 'removing' && record.promise !== undefined) return record.promise;
    if (record.state !== 'ready') return Promise.resolve({ ok: true });
    record.state = 'removing';
    const removal = removeOwnedLoaderEntry(loader, record.entryId, { logger, waitForTeardown: true }).then(
      () => {
        if (ownedMounts.get(serverName) === record) ownedMounts.delete(serverName);
        if (mountedMcp.get(serverName) === record.entryId) mountedMcp.delete(serverName);
        record.state = 'removed';
        return { ok: true };
      },
      (error) => {
        record.state = 'ready';
        record.removal = undefined;
        record.promise = Promise.resolve();
        if (!isCurrentGeneration()) throw generationSignal.reason ?? error;
        logger.warn(`mcp-skill-manager: unmount of "${serverName}" failed (${record.entryId}): ${String(error)}`);
        return { ok: false, error };
      },
    );
    record.removal = removal;
    record.promise = removal;
    return removal;
  }

  async function syncUserMcpMounts() {
    const names = new Set([
      ...store.get().mcp.filter((server) => server.addedByUser).map((server) => server.serverName),
      ...ownedMounts.keys(),
    ]);
    const tasks = [];
    for (const serverName of names) {
      if (!isCurrentGeneration()) return;
      const start = Promise.resolve().then(() => {
        if (!isCurrentGeneration()) return undefined;
        const latest = mcpServerByName(store.get(), serverName);
        if (latest === undefined || !latest.addedByUser) {
          if (ownedMounts.has(serverName)) return unmountMcpServer(serverName);
          return undefined;
        }
        if (latest.enabled) return mountMcpServer(latest);
        return unmountMcpServer(serverName);
      });
      tasks.push(start);
      await new Promise((resolve) => setImmediate(resolve));
      await store.waitForCommits();
    }
    await Promise.allSettled(tasks);
  }

  // ── 5) shared business logic (tools + RPC) ───────────────────────────────
  /** Re-apply every dynamic effect after a state change. */
  function applyStateEffects() {
    refreshSkillCatalogs();
    applyMcpRestrictionsToAll();
  }

  function applyStateEffectsIfCurrent() {
    if (!isCurrentGeneration()) return;
    applyStateEffects();
  }

  function requireGroup(state, id) {
    const group = groupById(state, id);
    if (group === undefined) throw new McpError('not-found', `group "${id}" does not exist`, { id });
    return group;
  }

  function requireUserServer(state, serverName) {
    const server = mcpServerByName(state, serverName);
    if (server === undefined) {
      throw new McpError('not-found', `MCP server "${serverName}" is not managed by this plugin`, { serverName });
    }
    if (!server.addedByUser) {
      throw new McpError('invalid-args', `MCP server "${serverName}" is profile-configured and cannot be removed`, { serverName });
    }
    return server;
  }

  function mapConnectorError(error, serverName) {
    if (error instanceof McpError) return error;
    const message = error instanceof Error ? error.message : String(error);
    const code = error?.code === 'connectors/conflict' ? 'conflict' : 'refused';
    return new McpError(code, message, { serverName });
  }

  function connectorResidualError(error, rowId) {
    return new McpError(
      error.code,
      `${error.message}; the official connector row "${rowId}" may remain and must be removed from the Connectors page`,
      error.fields,
    );
  }

  function mcpServerFingerprint(server) {
    const env = Object.entries(server.env ?? {}).sort(([left], [right]) => left.localeCompare(right));
    return JSON.stringify({
      serverName: server.serverName,
      transport: server.transport,
      command: server.command ?? null,
      args: [...(server.args ?? [])],
      env,
      url: server.url ?? null,
      enabled: server.enabled,
      addedByUser: server.addedByUser,
      instanceId: server.instanceId ?? null,
    });
  }
  /** Irreversible digest of the source identity, safe to persist in the import journal. */
  function mcpServerDigest(server) {
    return createHash('sha256').update(mcpServerFingerprint(server)).digest('hex');
  }
  /** Whether a journal record still describes the source entry. */
  function journalSourceMatches(record, server) {
    if (server?.addedByUser !== true) return false;
    if (typeof record?.sourceDigest === 'string') return mcpServerDigest(server) === record.sourceDigest;
    return mcpServerFingerprint(server) === record?.sourceFingerprint;
  }
  /** Credential references literally named by a local source template (kept as-is by the official save). */
  function sourceCredentialRefs(server) {
    const refs = new Set();
    for (const key of Object.keys(server?.env ?? {})) {
      const value = String(server.env[key] ?? '');
      for (const match of value.matchAll(/\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/g)) refs.add(match[1]);
    }
    return [...refs];
  }

  async function readConnectorListing(connectors, serverName) {
    const controller = new AbortController();
    let iterator;
    try {
      const stream = connectors.watchServers(controller.signal);
      if (stream === undefined || stream === null || typeof stream[Symbol.asyncIterator] !== 'function') {
        throw new McpError('unavailable', 'the official Connectors configuration is unavailable in this profile', { serverName });
      }
      iterator = stream[Symbol.asyncIterator]();
      const first = await iterator.next();
      const listing = first?.done ? undefined : first?.value;
      if (listing === null || typeof listing !== 'object'
        || listing.available !== true || typeof listing.revision !== 'string') {
        throw new McpError('unavailable', 'the official Connectors configuration is unavailable in this profile', { serverName });
      }
      return listing;
    } catch (error) {
      if (error instanceof McpError) throw error;
      throw new McpError('unavailable', 'the official Connectors configuration is unavailable in this profile', { serverName });
    } finally {
      try { controller.abort(); } catch {}
      if (iterator !== undefined && typeof iterator.return === 'function') {
        try { await iterator.return(); } catch {}
      }
    }
  }

  // ── 5a) conditional official-row ownership transactions ──────────────────
  async function synchronizeEditorView(editor) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const entries = editor.entries();
      if (!Array.isArray(entries) || entries.length === 0) return void editor.configuration();
      try { await editor.synchronize(entries[0]); return; } catch (error) { if (attempt === 2) throw error; }
    }
  }
  async function ownedRowView(entry, targetInserted) {
    const config = entry.options.config;
    const raw = editableOfficialRaw(config);
    let state = 'failed';
    if (entry.disabled) state = 'off';
    else if (entry.fiber) { try { await entry.fiber.await(); state = entry.fiber.state === 2 ? 'on' : 'failed'; } catch {} }
    return { id: entry.options.id, name: typeof config?.serverName === 'string' ? config.serverName : entry.options.id, state, ...(raw === undefined ? {} : { raw }), inherited: !targetInserted };
  }
  async function synchronizedOwnedEntry(editor, args) {
    const entry = editor.entries().find((candidate) => candidate.options.id === args.rowId);
    if (entry === undefined || entry.options.name !== SERVER_ROW) throw new OwnershipMismatch('official connector row is missing');
    let beforePatches;
    try { beforePatches = await editor.synchronize(entry); }
    catch { throw new OwnershipMismatch('official connector row changed during reload'); }
    if (!editor.entries().includes(entry)) throw new OwnershipMismatch('official connector row changed during reload');
    const target = editor.configuration().find((row) => row.entry === entry);
    if (target?.inserted !== true) throw new OwnershipMismatch('official connector row is not inserted by the profile patch');
    const view = await ownedRowView(entry, target.inserted);
    if (!isExactOwnedOfficialRow(view, {
      serverName: args.serverName, expectedRaw: args.expectedRaw, expectedState: args.expectedState,
    })) throw new OwnershipMismatch('official connector row no longer matches the imported config');
    checkPlainRowOverrides(beforePatches, args.rowId, args.expectedState);
    return { entry, beforePatches };
  }
  function collectOwnedCredentialRefs(editor, entry, serverName, preexistingRefs) {
    const foreign = new Set();
    for (const row of editor.configuration()) {
      if (row.entry === entry) continue;
      for (const ref of officialEntryRefs(row.entry.options.config)) foreign.add(ref);
    }
    const known = new Set(Array.isArray(preexistingRefs) ? preexistingRefs : []);
    const prefix = connectorCredentialRef(serverName, '');
    return officialEntryRefs(entry.options.config).filter((ref) => ref.startsWith(prefix) && !foreign.has(ref) && !known.has(ref));
  }
  async function releaseCredentialRefs(refs, preexistingRefs) {
    const credentials = ctx.get('credentials');
    if (!Array.isArray(refs) || refs.length === 0 || typeof credentials?.unset !== 'function') return;
    const known = new Set(Array.isArray(preexistingRefs) ? preexistingRefs : []);
    for (const ref of refs) {
      if (known.has(ref)) continue;
      try { await credentials.unset(ref); } catch (error) { logger.warn(`mcp-skill-manager: release of connector credential "${ref}" failed: ${String(error)}`); }
    }
  }
  async function removeOwnedRowInLock(editor, args) {
    const { entry, beforePatches } = await synchronizedOwnedEntry(editor, args);
    const refsToRelease = collectOwnedCredentialRefs(editor, entry, args.serverName, args.preexistingRefs);
    await editor.commit(beforePatches, new Map(), (document, items) => {
      verifyPatchDocument(document, items, args, args.expectedState === 'on' ? 'remove-on' : 'remove-off');
      removeRowFromPatchDocument(document, items, args.rowId);
    });
    return { removed: true, refsToRelease };
  }
  async function rollbackDisabledRowInLock(editor, args) {
    const entry = editor.entries().find((candidate) => candidate.options.id === args.rowId);
    if (entry === undefined || entry.options.name !== SERVER_ROW) return { removed: false };
    let beforePatches;
    try { beforePatches = await editor.synchronize(entry); }
    catch { return { removed: false }; }
    const target = editor.entries().includes(entry) ? editor.configuration().find((row) => row.entry === entry) : undefined;
    if (target?.inserted !== true) return { removed: false };
    const raw = editableOfficialRaw(entry.options.config);
    if (raw === undefined || !isDeepStrictEqual(canonicalActualRaw(raw), args.expectedRaw)) return { removed: false };
    const refsToRelease = collectOwnedCredentialRefs(editor, entry, args.serverName, args.preexistingRefs);
    try {
      await editor.commit(beforePatches, new Map(), (document, items) => {
        verifyPatchDocument(document, items, args, 'remove-off');
        removeRowFromPatchDocument(document, items, args.rowId);
      });
    } catch (error) {
      if (error instanceof OwnershipMismatch) return { removed: false };
      throw error;
    }
    return { removed: true, refsToRelease };
  }
  async function verifyDisabledRowInLock(editor, entry, args) {
    try {
      if (!editor.entries().includes(entry)) return { ok: false };
      await editor.synchronize(entry);
      const target = editor.entries().includes(entry) ? editor.configuration().find((row) => row.entry === entry) : undefined;
      if (target?.inserted !== true) return { ok: false };
      const raw = editableOfficialRaw(entry.options.config);
      if (raw === undefined || !isDeepStrictEqual(canonicalActualRaw(raw), args.expectedRaw)) return { ok: false };
      return { ok: (await ownedRowView(entry, target.inserted)).state === 'off' };
    } catch { return { ok: false }; }
  }
  async function ownedRowTxn(editor, args) {
    let outcome; let refsToRelease = [];
    try {
      await editor.exclusive(async () => {
        const result = await removeOwnedRowInLock(editor, args);
        refsToRelease = result.refsToRelease ?? []; outcome = { kind: 'removed' };
      });
    } catch (error) {
      return error instanceof OwnershipMismatch ? { kind: 'preserved-conflict', reason: error.message } : { kind: 'failed', error };
    }
    await releaseCredentialRefs(refsToRelease, args.preexistingRefs);
    return outcome;
  }
  /** Credential references literally named by any local source (templates must survive an import rollback). */
  function localCredentialRefs(state) {
    const refs = new Set();
    for (const entry of Array.isArray(state?.mcp) ? state.mcp : []) {
      for (const ref of sourceCredentialRefs(entry)) refs.add(ref);
    }
    return [...refs];
  }
  /** Credential references of this server that already resolve before the official save. */
  async function configuredCredentialRefs(server) {
    const credentials = ctx.get('credentials');
    if (typeof credentials?.describe !== 'function') return [];
    const refs = [];
    for (const key of Object.keys(server?.env ?? {})) {
      const value = String(server.env[key] ?? '');
      if (value === '' || value.includes('${credential:')) continue;
      const ref = connectorCredentialRef(server.serverName, `ENV_${key}`);
      try {
        const info = await credentials.describe(ref);
        if (info?.configured === true && info.source === 'file') refs.push(ref);
      } catch (error) { logger.warn(`mcp-skill-manager: credential check for "${ref}" failed: ${String(error)}`); refs.push(ref); }
    }
    return refs;
  }
  async function preexistingCredentialRefs(server) {
    const state = store.get();
    return [...new Set([...localCredentialRefs(state), ...(await configuredCredentialRefs(server))])];
  }
  async function commitSource(editor, args, { serverName, sourceFingerprint, disabled, recordJournalPhase, preexistingRefs }) {
    const txnArgs = { ...args, preexistingRefs };
    let outcome = { kind: 'failed', error: new Error('import transaction did not run') };
    let refsToRelease = [];
    try {
      await editor.exclusive(async () => {
        const { entry, beforePatches } = await synchronizedOwnedEntry(editor, { ...txnArgs, expectedState: 'on' });
        const rollback = async () => {
          let rolled = { removed: false };
          try {
            rolled = disabled ? await rollbackDisabledRowInLock(editor, txnArgs)
              : await removeOwnedRowInLock(editor, { ...txnArgs, expectedState: 'on' });
          } catch (error) {
            if (!(error instanceof OwnershipMismatch)) logger.warn(`mcp-skill-manager: rollback of "${serverName}" failed: ${String(error)}`);
          }
          if (rolled.removed) refsToRelease = rolled.refsToRelease ?? [];
          return rolled.removed === true;
        };
        if (disabled) {
          await editor.commit(beforePatches, new Map(), (document, items) => {
            verifyPatchDocument(document, items, txnArgs, 'disable-on');
            document.add(document.createNode({ id: args.rowId, disabled: true }));
          });
          if (!(await verifyDisabledRowInLock(editor, entry, txnArgs)).ok) {
            await rollback();
            outcome = { kind: 'conflict', residual: false };
            return;
          }
          await recordJournalPhase('official-off');
        }
        const marker = { sourceReplaced: false };
        let result;
        let writeError;
        try {
          result = await store.mutate((latestState) => {
            const current = mcpServerByName(latestState, serverName);
            if (current?.addedByUser !== true || mcpServerFingerprint(current) !== sourceFingerprint) { marker.sourceReplaced = true; return { value: undefined }; }
            return { nextState: { ...latestState, mcp: latestState.mcp.filter((server) => server.serverName !== serverName) }, value: { serverName } };
          });
        } catch (error) { writeError = error; }
        if (writeError !== undefined) {
          const removed = await rollback();
          outcome = { kind: writeError?.code === 'stale-generation' ? 'stale' : 'write-error', error: writeError, residual: !removed, removed };
          return;
        }
        if (result.stale === true) {
          outcome = { kind: 'stale', error: generationSignal.reason ?? new Error('plugin generation was unloaded during import') };
          return;
        }
        if (marker.sourceReplaced) {
          outcome = { kind: 'conflict', residual: false, removed: await rollback() };
          return;
        }
        outcome = { kind: 'success', value: result.value ?? { serverName } };
      });
    } catch (error) {
      outcome = error instanceof OwnershipMismatch ? { kind: 'conflict', residual: false } : { kind: 'failed', error };
    }
    await releaseCredentialRefs(refsToRelease, preexistingRefs);
    return outcome;
  }
  function hasOfficialServerRow(listing, rowId, serverName) {
    return (Array.isArray(listing?.servers) ? listing.servers : []).some((row) => isPlainRecord(row) && (row.id === rowId || row.name === serverName));
  }
  function liveSessionIds() {
    try {
      return new Set(ctx.agents.list().map((agent) => agent.id));
    } catch {
      return new Set();
    }
  }

  function requireLiveSession(sessionId) {
    if (!liveSessionIds().has(sessionId)) {
      throw new McpError('not-found', `session "${sessionId}" is not live`, { sessionId });
    }
    return sessionId;
  }

  /**
   * Borrow the host's default preset scope without creating an Agent, the
   * same cold-read path the session skill catalog uses. The returned lease
   * must be disposed after the scoped reads settle.
   */
  async function acquirePresetScope() {
    const presets = ctx.get('agentPresets');
    if (presets === undefined || presets === null || typeof presets.acquireScope !== 'function') return undefined;
    try {
      return await presets.acquireScope();
    } catch (error) {
      ctx.logger.warn(`mcp-skill-manager: default preset skill scope unavailable: ${String(error)}`);
      return undefined;
    }
  }

  async function releasePresetScope(lease) {
    if (lease === undefined) return;
    const dispose = typeof Symbol.asyncDispose === 'symbol' ? lease[Symbol.asyncDispose] : undefined;
    if (typeof dispose !== 'function') return;
    try {
      await dispose.call(lease);
    } catch (error) {
      ctx.logger.warn(`mcp-skill-manager: preset skill scope release failed: ${String(error)}`);
    }
  }

  const api = {
    async stateGet() {
      return snapshotState(store.get());
    },
    async skillsList() {
      // The host-plane skills service only sees the global layer (bundled
      // repository providers such as aegis). User/project skill roots are
      // served by the agent-plane filesystem provider, so the manager must
      // read each live agent's view (global + agent layers) to list the full
      // catalog; without an agent scope the user-dsh skills never appear.
      const byName = new Map();
      const agentCwds = new Set();
      for (const agent of ctx.agents.list()) {
        const skills = agent.ctx.get('skills');
        if (skills === undefined) continue;
        const cwd = agent.session?.header?.cwd;
        if (typeof cwd === 'string' && cwd.length > 0) agentCwds.add(cwd);
        const all = await skills.list({
          cwd,
          scope: agent,
        });
        for (const skill of all) if (!byName.has(skill.name)) byName.set(skill.name, skill);
      }
      // Registered workspaces stay pickable while idle: in the default Web
      // composition the global filesystem provider is disabled and project
      // skills live in the preset layer. Read them through the host's default
      // preset scope lease, falling back to the global host view only when no
      // preset registry is present. Cwds already covered by a live agent are
      // skipped so one directory is collected once.
      const registry = ctx.get('workspaceRegistry');
      if (registry !== undefined) {
        let workspaces = [];
        try {
          workspaces = registry.list();
        } catch (error) {
          ctx.logger.warn(`mcp-skill-manager: workspace registry unavailable: ${String(error)}`);
        }
        const environments = registry.environments;
        const cwds = [];
        for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
          let cwd = typeof workspace?.path === 'string' && workspace.path.length > 0 ? workspace.path : undefined;
          if (cwd === undefined) {
            const environmentId = workspace?.defaultEnvironmentId;
            if (typeof environmentId !== 'string' || environmentId.length === 0) continue;
            if (environments === undefined || environments === null || typeof environments.mainDirectory !== 'function') continue;
            try {
              cwd = environments.mainDirectory(environmentId);
            } catch (error) {
              ctx.logger.warn(
                `mcp-skill-manager: workspace "${String(workspace?.id ?? 'unknown')}" environment "${environmentId}" unavailable: ${String(error)}`,
              );
              continue;
            }
          }
          if (typeof cwd !== 'string' || cwd.length === 0 || agentCwds.has(cwd)) continue;
          if (!cwds.includes(cwd)) cwds.push(cwd);
        }
        // Collect concurrently: one unreadable workspace must not blank out
        // the picker, and allSettled keeps results in registry order.
        let collected = [];
        if (cwds.length > 0) {
          const lease = await acquirePresetScope();
          try {
            const scoped = lease === undefined ? undefined : lease.key;
            collected = await Promise.allSettled(cwds.map(async (cwd) => ctx.skills.list({
              cwd,
              ...(scoped === undefined ? {} : { scope: scoped }),
            })));
          } finally {
            await releasePresetScope(lease);
          }
        }
        for (let index = 0; index < collected.length; index += 1) {
          const result = collected[index];
          if (result.status === 'rejected') {
            ctx.logger.warn(`mcp-skill-manager: skills of workspace "${cwds[index]}" unavailable: ${String(result.reason)}`);
            continue;
          }
          for (const skill of result.value) {
            if (!byName.has(skill.name)) byName.set(skill.name, skill);
          }
        }
      }
      if (byName.size === 0) {
        // No live agents (or none resolve skills): fall back to the host view.
        for (const skill of await ctx.skills.list()) if (!byName.has(skill.name)) byName.set(skill.name, skill);
      }
      const sorted = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
      return {
        skills: sorted.map((skill) => ({
          name: skill.name,
          description: skill.description,
          invocation: {
            modelInvocable: skill.invocation.modelInvocable,
            userInvocable: skill.invocation.userInvocable,
          },
        })),
      };
    },
    async sessionGet(args) {
      const { sessionId } = args ?? {};
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new McpError('invalid-args', 'session.get requires { sessionId }', {
          sessionId: receivedField(sessionId),
        });
      }
      requireLiveSession(sessionId);
      return sessionSelection(store.get(), sessionId);
    },
    async sessionSet(args) {
      const { sessionId, enabledGroupIds } = args ?? {};
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new McpError('invalid-args', 'session.set requires { sessionId, enabledGroupIds: string[] | null }', {
          sessionId: receivedField(sessionId),
        });
      }
      if (enabledGroupIds !== null && (!Array.isArray(enabledGroupIds) || enabledGroupIds.some((id) => typeof id !== 'string' || id.length === 0))) {
        throw new McpError('invalid-args', 'session.set requires { sessionId, enabledGroupIds: string[] | null }', {
          enabledGroupIds: receivedField(enabledGroupIds),
        });
      }
      store.assertActive();
      requireLiveSession(sessionId);
      await store.mutate((state) => {
        if (enabledGroupIds !== null) {
          for (const id of enabledGroupIds) {
            if (groupById(state, id) === undefined) {
              throw new McpError('not-found', `group "${id}" does not exist`, { groupId: id });
            }
          }
        }
        const sessions = { ...state.sessions };
        if (enabledGroupIds === null) delete sessions[sessionId];
        else sessions[sessionId] = { enabledGroupIds: [...new Set(enabledGroupIds)] };
        return { nextState: { ...state, sessions }, value: undefined };
      });
      if (isCurrentGeneration()) refreshSkillCatalogFor(sessionId);
      return api.sessionGet({ sessionId });
    },
    async groupsCreate(args) {
      const nameArg = typeof args?.name === 'string' ? args.name.trim() : '';
      if (nameArg.length === 0) {
        throw new McpError('invalid-args', 'group name must be a non-empty string', {
          name: receivedField(args?.name),
        });
      }
      store.assertActive();
      const id = randomUUID();
      const result = await store.mutate((state) => ({
        nextState: { ...state, groups: [...state.groups, { id, name: nameArg, enabled: true, skills: [] }] },
        value: id,
      }));
      if (result.changed) applyStateEffectsIfCurrent();
      return { id };
    },
    async groupsRename(args) {
      const { id } = args ?? {};
      const nameArg = typeof args?.name === 'string' ? args.name.trim() : '';
      if (typeof id !== 'string' || nameArg.length === 0) {
        throw new McpError('invalid-args', 'rename requires { id, name }', {
          ...(typeof id === 'string' ? {} : { id: receivedField(id) }),
          ...(nameArg.length === 0 ? { name: receivedField(args?.name) } : {}),
        });
      }
      store.assertActive();
      const result = await store.mutate((state) => {
        requireGroup(state, id);
        return {
          nextState: {
            ...state,
            groups: state.groups.map((group) => (group.id === id ? { ...group, name: nameArg } : group)),
          },
          value: { id, name: nameArg },
        };
      });
      if (result.changed) applyStateEffectsIfCurrent();
      return { id, name: nameArg };
    },
    async groupsDelete(args) {
      const { id } = args ?? {};
      if (typeof id !== 'string') {
        throw new McpError('invalid-args', 'delete requires { id }', { id: receivedField(id) });
      }
      store.assertActive();
      const result = await store.mutate((state) => {
        requireGroup(state, id);
        return {
          nextState: { ...state, groups: state.groups.filter((group) => group.id !== id) },
          value: { id },
        };
      });
      if (result.changed) applyStateEffectsIfCurrent();
      return { id };
    },
    async groupsSetEnabled(args) {
      const { id, enabled } = args ?? {};
      if (typeof id !== 'string' || typeof enabled !== 'boolean') {
        throw new McpError('invalid-args', 'setEnabled requires { id, enabled: boolean }', {
          ...(typeof id === 'string' ? {} : { id: receivedField(id) }),
          ...(typeof enabled === 'boolean' ? {} : { enabled: receivedField(enabled) }),
        });
      }
      store.assertActive();
      const result = await store.mutate((state) => {
        requireGroup(state, id);
        return {
          nextState: {
            ...state,
            groups: state.groups.map((group) => (group.id === id ? { ...group, enabled } : group)),
          },
          value: { id, enabled },
        };
      });
      if (result.changed) applyStateEffectsIfCurrent();
      return { id, enabled };
    },
    async groupsAddSkill(args) {
      const { id } = args ?? {};
      const names = Array.isArray(args?.skills)
        ? args.skills.filter((s) => typeof s === 'string' && s.length > 0)
        : [];
      if (!Array.isArray(args?.skills) && typeof args?.skill === 'string' && args.skill.length > 0) names.push(args.skill);
      if (typeof id !== 'string' || names.length === 0) {
        throw new McpError('invalid-args', 'addSkill requires { id, skill } or { id, skills: [...] }', {
          ...(typeof id === 'string' ? {} : { id: receivedField(id) }),
          ...(names.length === 0 ? { skills: receivedField(args?.skills ?? args?.skill) } : {}),
        });
      }
      store.assertActive();
      const result = await store.mutate((state) => {
        const next = addSkillsToGroup(state, id, names);
        if (next === state) return { value: requireGroup(state, id).skills };
        return { nextState: next, value: requireGroup(next, id).skills };
      });
      if (result.changed) applyStateEffectsIfCurrent();
      return { id, skills: [...result.value] };
    },
    async groupsRemoveSkill(args) {
      const { id } = args ?? {};
      const names = Array.isArray(args?.skills)
        ? args.skills.filter((s) => typeof s === 'string' && s.length > 0)
        : [];
      if (!Array.isArray(args?.skills) && typeof args?.skill === 'string' && args.skill.length > 0) names.push(args.skill);
      if (typeof id !== 'string' || names.length === 0) {
        throw new McpError('invalid-args', 'removeSkill requires { id, skill } or { id, skills: [...] }', {
          ...(typeof id === 'string' ? {} : { id: receivedField(id) }),
          ...(names.length === 0 ? { skills: receivedField(args?.skills ?? args?.skill) } : {}),
        });
      }
      store.assertActive();
      const result = await store.mutate((state) => {
        const next = removeSkillsFromGroup(state, id, names);
        if (next === state) return { value: requireGroup(state, id).skills };
        return { nextState: next, value: requireGroup(next, id).skills };
      });
      if (result.changed) applyStateEffectsIfCurrent();
      return { id, skills: [...result.value] };
    },
    async mcpList() {
      const schemas = liveToolDefinitions() ?? [];
      const state = store.get();
      const servers = [];
      const seen = new Set();
      for (const entry of loader.entries()) {
        if (entry.options.name !== MCP_PLUGIN_NAME) continue;
        if (String(entry.options.id ?? '').startsWith(MCP_ENTRY_PREFIX)) continue; // our own dynamic mounts
        const serverName = entry.options.config?.serverName;
        if (typeof serverName !== 'string') continue;
        seen.add(serverName);
        const stateEntry = mcpServerByName(state, serverName);
        servers.push({
          serverName,
          source: 'profile',
          enabled: stateEntry === undefined ? true : stateEntry.enabled,
          toolCount: toolsOfServer(schemas, serverName).length,
          live: entry.fiber !== undefined && !entry.disabled,
        });
      }
      for (const server of state.mcp) {
        if (!server.addedByUser || seen.has(server.serverName)) continue;
        seen.add(server.serverName);
        servers.push({
          serverName: server.serverName,
          source: 'user',
          enabled: server.enabled,
          toolCount: toolsOfServer(schemas, server.serverName).length,
          live: isEntryLive(ownedMounts.get(server.serverName)),
        });
      }
      return { servers };
    },
    async mcpToggle(args) {
      const { serverName, enabled } = args ?? {};
      const validName = typeof serverName === 'string' && isValidServerName(serverName);
      if (!validName || typeof enabled !== 'boolean') {
        throw new McpError('invalid-args', 'toggle requires { serverName, enabled: boolean }', {
          ...(validName ? {} : { serverName: receivedField(serverName) }),
          ...(typeof enabled === 'boolean' ? {} : { enabled: receivedField(enabled) }),
        });
      }
      store.assertActive();
      const current = mcpServerByName(store.get(), serverName);
      if (current !== undefined && current.addedByUser && !enabled) {
        let detached;
        try {
          detached = await unmountMcpServer(serverName);
        } catch (error) {
          if (!store.isCurrent()) throw generationSignal.reason ?? error;
          throw error;
        }
        if (!detached.ok) {
          const reason = detached.error instanceof Error ? detached.error.message : String(detached.error);
          throw new McpError('refused', `MCP server "${serverName}" could not be detached: ${reason}`, { serverName });
        }
        if (!store.isCurrent()) throw generationSignal.reason ?? new Error('plugin generation was unloaded');
      }
      const result = await store.mutate((state) => {
        const server = mcpServerByName(state, serverName);
        if (server === undefined) {
          const profileCfg = profileServerConfig(serverName);
          if (profileCfg === undefined) {
            throw new McpError('not-found', `MCP server "${serverName}" is not known`, { serverName });
          }
          return {
            nextState: {
              ...state,
              mcp: [...state.mcp, {
                serverName,
                transport: profileCfg.transport,
                ...(profileCfg.command === undefined ? {} : { command: profileCfg.command }),
                ...(profileCfg.url === undefined ? {} : { url: profileCfg.url }),
                enabled,
                addedByUser: false,
              }],
            },
            value: { serverName, enabled },
          };
        }
        return {
          nextState: {
            ...state,
            mcp: state.mcp.map((m) => (m.serverName === serverName ? { ...m, enabled } : m)),
          },
          value: { serverName, enabled },
        };
      });
      if (isCurrentGeneration()) {
        const latest = mcpServerByName(store.get(), serverName);
        if (latest !== undefined && latest.addedByUser && latest.enabled) {
          await mountMcpServer(latest);
        }
        applyStateEffectsIfCurrent();
      }
      return result.value;
    },
    async mcpAdd(args) {
      const input = validateMcpServerInput(args ?? {});
      store.assertActive();
      if (isProfileServer(input.serverName)) {
        throw new McpError('invalid-args', `MCP server "${input.serverName}" is already configured in the profile`, {
          serverName: input.serverName,
        });
      }
      const server = { ...input, enabled: true, addedByUser: true, instanceId: randomUUID() };
      const result = await store.mutate((state) => {
        if (mcpServerByName(state, input.serverName) !== undefined) {
          throw new McpError('invalid-args', `MCP server "${input.serverName}" is already managed`, {
            serverName: input.serverName,
          });
        }
        return { nextState: { ...state, mcp: [...state.mcp, server] }, value: server };
      });
      await mountMcpServer(result.value);
      applyStateEffectsIfCurrent();
      return { serverName: input.serverName };
    },
    async mcpRemove(args) {
      const { serverName } = args ?? {};
      if (typeof serverName !== 'string' || !isValidServerName(serverName)) {
        throw new McpError('invalid-args', 'remove requires { serverName }', {
          serverName: receivedField(serverName),
        });
      }
      store.assertActive();
      requireUserServer(store.get(), serverName);
      let detached;
      try {
        detached = await unmountMcpServer(serverName);
      } catch (error) {
        if (!store.isCurrent()) throw generationSignal.reason ?? error;
        throw error;
      }
      if (!detached.ok) {
        const reason = detached.error instanceof Error ? detached.error.message : String(detached.error);
        throw new McpError('refused', `MCP server "${serverName}" could not be detached: ${reason}`, { serverName });
      }
      if (!store.isCurrent()) throw generationSignal.reason ?? new Error('plugin generation was unloaded');
      const result = await store.mutate((state) => {
        requireUserServer(state, serverName);
        return {
          nextState: { ...state, mcp: state.mcp.filter((m) => m.serverName !== serverName) },
          value: { serverName },
        };
      });
      if (result.changed) applyStateEffectsIfCurrent();
      return result.value;
    },
    async mcpImportToConnector(args) {
      const { serverName } = args ?? {};
      if (typeof serverName !== 'string' || !isValidServerName(serverName)) throw new McpError('invalid-args', 'importToConnector requires { serverName }', { serverName: receivedField(serverName) });
      store.assertActive();
      const server = mcpServerByName(store.get(), serverName);
      if (server === undefined) throw new McpError('not-found', `MCP server "${serverName}" is not managed by this plugin`, { serverName });
      if (!server.addedByUser) throw new McpError('invalid-args', `MCP server "${serverName}" is profile-configured and cannot be imported into the official Connectors configuration`, { serverName });
      const connectors = ctx.get('connectors');
      if (connectors?.watchServers === undefined || typeof connectors.watchServers !== 'function' || typeof connectors.saveServer !== 'function') {
        throw new McpError('unavailable', 'the official Connectors service is unavailable', { serverName });
      }
      const editor = ctx.get('configEditor');
      if (!canConditionalEditor(editor)) throw new McpError('unavailable', 'the official configuration editor cannot guarantee conditional import ownership', { serverName });
      const sourceFingerprint = mcpServerFingerprint(server);
      const sourceConflictError = () => new McpError('conflict', `MCP server "${serverName}" changed while the import was in progress`, { serverName });
      const sourceEntryMatches = () => {
        const latest = mcpServerByName(store.get(), serverName);
        return latest !== undefined && latest.addedByUser === true && mcpServerFingerprint(latest) === sourceFingerprint;
      };
      const draft = connectorImportDraft(server);
      const rowId = `mcp-server-${serverName}`;
      const expectedRaw = canonicalExpectedRaw(draft);
      let listing;
      let preexisting = false;
      try {
        await editor.exclusive(async () => {
          await synchronizeEditorView(editor);
          listing = await readConnectorListing(connectors, serverName);
          preexisting = hasOfficialServerRow(listing, rowId, serverName);
        });
      } catch (error) {
        throw error instanceof McpError ? error : mapConnectorError(error, serverName);
      }
      if (preexisting) throw new McpError('conflict', `the official Connectors configuration already has a server row "${rowId}" for "${serverName}"`, { serverName });
      store.assertActive();
      if (!sourceEntryMatches()) throw sourceConflictError();
      const sourceDigest = mcpServerDigest(server);
      const preexistingRefs = await preexistingCredentialRefs(server);
      const attemptId = randomUUID();
      const journalRecord = {
        attemptId, serverName, sourceDigest, rowId, expectedRaw,
        expectedRawHash: createHash('sha256').update(JSON.stringify(expectedRaw)).digest('hex'),
        preexistingRefs,
        phase: 'prepared', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
      const recordPhase = async (phase) => {
        journalRecord.phase = phase; journalRecord.updatedAt = new Date().toISOString();
        await journalPut(journalRecord, phase);
      };
      await recordPhase('prepared');
      let detached;
      try {
        detached = await unmountMcpServer(serverName);
      } catch (error) {
        await journalRemove(attemptId);
        if (!store.isCurrent()) throw generationSignal.reason ?? error;
        throw error;
      }
      if (!detached.ok) {
        await journalRemove(attemptId);
        const reason = detached.error instanceof Error ? detached.error.message : String(detached.error);
        throw new McpError('refused', `MCP server "${serverName}" could not be detached before import: ${reason}`, { serverName });
      }
      store.assertActive();
      if (!sourceEntryMatches()) {
        await journalRemove(attemptId);
        throw sourceConflictError();
      }
      try {
        await connectors.saveServer(draft, listing.revision);
      } catch (error) {
        await journalRemove(attemptId);
        if (!store.isCurrent()) throw generationSignal.reason ?? error;
        const mapped = mapConnectorError(error, serverName);
        if (server.enabled && sourceEntryMatches() && store.isCurrent()) {
          const latest = mcpServerByName(store.get(), serverName);
          if (latest?.enabled) await mountMcpServer(latest);
          applyStateEffectsIfCurrent();
        }
        throw mapped;
      }
      await recordPhase('official-created');
      const txn = { rowId, serverName, expectedRaw, preexistingRefs };
      if (!store.isCurrent() || !sourceEntryMatches()) {
        const failure = !store.isCurrent()
          ? (generationSignal.reason ?? new Error('plugin generation was unloaded during import'))
          : sourceConflictError();
        const removed = await ownedRowTxn(editor, { ...txn, expectedState: 'on' });
        if (removed.kind === 'failed') {
          logger.warn(`mcp-skill-manager: import rollback of "${serverName}" failed: ${String(removed.error)}`);
          throw connectorResidualError(failure, rowId);
        }
        if (removed.kind === 'removed' && isCurrentGeneration()) {
          const latest = mcpServerByName(store.get(), serverName);
          if (latest?.addedByUser && latest.enabled) await mountMcpServer(latest).catch(() => {});
        }
        await journalRemove(attemptId);
        throw failure;
      }
      const outcome = await commitSource(editor, txn, {
        serverName, sourceFingerprint, disabled: !server.enabled, recordJournalPhase: recordPhase, preexistingRefs,
      });
      if (outcome.kind === 'success') {
        await recordPhase('committed'); await journalRemove(attemptId);
        if (isCurrentGeneration()) applyStateEffectsIfCurrent();
        return outcome.value;
      }
      if (outcome.kind === 'stale') { await journalRemove(attemptId); throw outcome.error; }
      if (outcome.kind === 'write-error') {
        if (!outcome.residual) await journalRemove(attemptId);
        if (server.enabled && outcome.removed && store.isCurrent() && sourceEntryMatches()) {
          const latest = mcpServerByName(store.get(), serverName);
          if (latest?.enabled) await mountMcpServer(latest);
        }
        const mapped = outcome.error instanceof McpError
          ? outcome.error
          : new McpError('write-failed', `failed to persist plugin state: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`, { serverName });
        throw outcome.residual ? connectorResidualError(mapped, rowId) : mapped;
      }
      if (outcome.kind === 'conflict') {
        await journalRemove(attemptId);
        if (outcome.removed === true && isCurrentGeneration()) {
          const latest = mcpServerByName(store.get(), serverName);
          if (latest?.addedByUser && latest.enabled) await mountMcpServer(latest).catch(() => {});
        }
        throw sourceConflictError();
      }
      logger.warn(`mcp-skill-manager: import of "${serverName}" failed: ${String(outcome.error)}`);
      const conflictError = sourceConflictError();
      const detail = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      throw connectorResidualError(new McpError('conflict', `${conflictError.message}: ${detail}`, { serverName }), rowId);
    },
  };

  // ── 6) manager_* tools (shared registry) ────────────────────────────────
  // The host half must stay free of external package imports so that
  // `dsh plugin add` alone works (Node resolves the plugin's imports from
  // the linked source directory, which has no node_modules). The compact
  // parameter/value specs below are converted to raw JSON schema locally.
  /** Convert the compact parameter spec to a raw JSON-schema object root. */
  function parameterSchema(spec) {
    const properties = {};
    const required = [];
    for (const [name, field] of Object.entries(spec ?? {})) {
      const { required: isRequired, ...rest } = field;
      properties[name] = rest;
      if (isRequired) required.push(name);
    }
    return {
      type: 'object',
      additionalProperties: false,
      properties,
      ...(required.length > 0 ? { required } : {}),
    };
  }

  /** Convert a compact value spec (required flags inside properties) to raw JSON schema. */
  function valueSchema(spec) {
    if (spec === undefined) return undefined;
    const convert = (node) => {
      if (node === null || typeof node !== 'object' || Array.isArray(node)) return node;
      const out = {};
      const required = [];
      for (const [key, value] of Object.entries(node)) {
        if (key === 'required' && value === true) continue; // hoisted to this level
        if (key === 'properties' && typeof value === 'object') {
          out.properties = {};
          for (const [pname, pnode] of Object.entries(value)) {
            if (pnode !== null && typeof pnode === 'object' && pnode.required === true) {
              required.push(pname);
              const { required: _drop, ...rest } = pnode;
              out.properties[pname] = convert(rest);
            } else {
              out.properties[pname] = convert(pnode);
            }
          }
        } else if (key === 'items' && typeof value === 'object') {
          out.items = convert(value);
        } else {
          out[key] = value;
        }
      }
      if (required.length > 0) out.required = required;
      return out;
    };
    return convert(spec);
  }

  const toolDisposers = [];
  const tool = (definition) => {
    toolDisposers.push(ctx.tools.register({
      ...definition,
      parameters: parameterSchema(definition.parameters),
      ...(definition.output === undefined
        ? {}
        : { output: { ...definition.output, schema: valueSchema(definition.output.schema) } }),
    }));
  };

  tool({
    name: 'manager_groups_list',
    description: 'List every skill group with its enabled flag and member skill names.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          groups: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                name: { type: 'string', required: true },
                enabled: { type: 'boolean', required: true },
                skills: { type: 'array', required: true, items: { type: 'string' } },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute() {
      // Return only the groups half: the output schema declares just
      // `groups`, and MCP server data is exposed via manager_mcp_list.
      const state = await api.stateGet();
      return { groups: state.groups };
    },
  });

  tool({
    name: 'manager_groups_create',
    description: 'Create a new skill group (enabled by default, empty member list). Returns the stable group id.',
    parameters: {
      name: { type: 'string', required: true, description: 'Display name of the new group.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'string', required: true } },
      },
      render: (args, value) => [{ type: 'text', text: `Group "${args.name}" created (id ${value.id}).` }],
    },
    async execute(args) {
      return api.groupsCreate(args);
    },
  });

  tool({
    name: 'manager_groups_delete',
    description: 'Delete a skill group by id. Its skills are not removed from other groups.',
    parameters: {
      id: { type: 'string', required: true, description: 'Stable group id.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
        },
      },
      render: (args) => [{ type: 'text', text: `Group ${args.id} deleted.` }],
    },
    async execute(args) {
      return api.groupsDelete(args);
    },
  });

  tool({
    name: 'manager_groups_rename',
    description: 'Rename a skill group by id.',
    parameters: {
      id: { type: 'string', required: true, description: 'Stable group id.' },
      name: { type: 'string', required: true, description: 'New display name.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          name: { type: 'string', required: true },
        },
      },
      render: (args) => [{ type: 'text', text: `Group ${args.id} renamed to "${args.name}".` }],
    },
    async execute(args) {
      return api.groupsRename(args);
    },
  });

  tool({
    name: 'manager_groups_set_enabled',
    description: 'Enable or disable a skill group. Disabling removes its skills from the injected catalog; enabling re-injects them (union-deduped across enabled groups).',
    parameters: {
      id: { type: 'string', required: true, description: 'Stable group id.' },
      enabled: { type: 'boolean', required: true, description: 'New enabled state.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          enabled: { type: 'boolean', required: true },
        },
      },
      render: (args) => [{ type: 'text', text: `Group ${args.id} ${args.enabled ? 'enabled' : 'disabled'}.` }],
    },
    async execute(args) {
      return api.groupsSetEnabled(args);
    },
  });

  tool({
    name: 'manager_groups_add_skill',
    description: 'Add a skill name to a group. The same skill may exist in several groups; injection dedups by union.',
    parameters: {
      id: { type: 'string', required: true, description: 'Stable group id.' },
      skill: { type: 'string', required: true, description: 'Skill name (kebab-case) to add.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          skills: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (args) => [{ type: 'text', text: `Skill "${args.skill}" added to group ${args.id}.` }],
    },
    async execute(args) {
      return api.groupsAddSkill(args);
    },
  });

  tool({
    name: 'manager_groups_remove_skill',
    description: 'Remove a skill name from a group.',
    parameters: {
      id: { type: 'string', required: true, description: 'Stable group id.' },
      skill: { type: 'string', required: true, description: 'Skill name to remove.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          skills: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (args) => [{ type: 'text', text: `Skill "${args.skill}" removed from group ${args.id}.` }],
    },
    async execute(args) {
      return api.groupsRemoveSkill(args);
    },
  });

  tool({
    name: 'manager_skills_list',
    description: 'List every skill currently available for picking group members (name, description, invocation policy), including skills of registered workspaces without a live session.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          skills: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                description: { type: 'string', required: true },
                invocation: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    modelInvocable: { type: 'boolean', required: true },
                    userInvocable: { type: 'boolean', required: true },
                  },
                },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute() {
      return api.skillsList();
    },
  });

  /** Shared output schema of manager_session_get / manager_session_set. */
  const sessionStateOutput = {
    type: 'object',
    additionalProperties: false,
    properties: {
      // Nullable is expressed as oneOf: the dsh-tools schema subset rejects
      // type arrays, and valueSchema() passes oneOf branches through raw.
      override: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              enabledGroupIds: { type: 'array', items: { type: 'string' } },
            },
            required: ['enabledGroupIds'],
          },
          { type: 'null' },
        ],
        required: true,
      },
      effectiveGroupIds: { type: 'array', required: true, items: { type: 'string' } },
    },
  };

  /** Resolve the calling session id from the tool execution context. */
  function requireSessionId(exec) {
    const sessionId = exec?.agent?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new McpError('invalid-args', 'session tools require the calling agent context', { agent: 'missing' });
    }
    return sessionId;
  }

  tool({
    name: 'manager_session_get',
    description: 'Show this session\'s skill-group selection: the explicit override (null = following the global group toggles) and the effective enabled group ids.',
    parameters: {},
    output: {
      schema: sessionStateOutput,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(_args, exec) {
      return api.sessionGet({ sessionId: requireSessionId(exec) });
    },
  });

  tool({
    name: 'manager_session_set',
    description: 'Set this session\'s skill-group selection: the listed group ids are injected into THIS session only (empty list injects none); pass null to follow the global group toggles again. Other sessions and the global toggles are unaffected.',
    parameters: {
      enabledGroupIds: {
        oneOf: [
          { type: 'array', items: { type: 'string' } },
          { type: 'null' },
        ],
        required: true,
        description: 'Group ids enabled for this session, or null to follow the global toggles.',
      },
    },
    output: {
      schema: sessionStateOutput,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      return api.sessionSet({ sessionId: requireSessionId(exec), enabledGroupIds: args.enabledGroupIds });
    },
  });

  tool({
    name: 'manager_mcp_list',
    description: 'List every MCP server (profile-configured and user-added) with source, enabled flag, live tool count, and activation state.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          servers: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                serverName: { type: 'string', required: true },
                source: { type: 'string', required: true },
                enabled: { type: 'boolean', required: true },
                toolCount: { type: 'number', required: true },
                live: { type: 'boolean', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute() {
      return api.mcpList();
    },
  });

  tool({
    name: 'manager_mcp_toggle',
    description: 'Enable or disable an MCP server. Profile-configured servers are restricted per agent (tools removed from the catalog); user-added servers are dynamically mounted/unmounted.',
    parameters: {
      serverName: { type: 'string', required: true, description: 'MCP server name.' },
      enabled: { type: 'boolean', required: true, description: 'New enabled state.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          serverName: { type: 'string', required: true },
          enabled: { type: 'boolean', required: true },
        },
      },
      render: (args) => [{ type: 'text', text: `MCP server "${args.serverName}" ${args.enabled ? 'enabled' : 'disabled'}.` }],
    },
    async execute(args) {
      return api.mcpToggle(args);
    },
  });

  tool({
    name: 'manager_mcp_add',
    description: 'Add a new user-managed MCP server (persisted and mounted immediately). stdio needs command/args/env; streamable-http needs url.',
    parameters: {
      serverName: { type: 'string', required: true, description: 'Unique server name (^[A-Za-z0-9_-]{1,32}$).' },
      transport: { type: 'string', required: true, description: '"stdio" or "streamable-http".' },
      command: { type: 'string', description: 'stdio: executable command.' },
      args: { type: 'array', items: { type: 'string' }, description: 'stdio: command arguments.' },
      env: { type: 'object', additionalProperties: true, description: 'stdio: environment overrides (string values).' },
      url: { type: 'string', description: 'streamable-http: endpoint URL.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          serverName: { type: 'string', required: true },
        },
      },
      render: (args) => [{ type: 'text', text: `MCP server "${args.serverName}" added.` }],
    },
    async execute(args) {
      return api.mcpAdd(args);
    },
  });

  tool({
    name: 'manager_mcp_remove',
    description: 'Remove a user-added MCP server (unmounts it and deletes its persisted entry). Profile-configured servers cannot be removed.',
    parameters: {
      serverName: { type: 'string', required: true, description: 'MCP server name.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          serverName: { type: 'string', required: true },
        },
      },
      render: (args) => [{ type: 'text', text: `MCP server "${args.serverName}" removed.` }],
    },
    async execute(args) {
      return api.mcpRemove(args);
    },
  });

  tool({
    name: 'manager_mcp_import_to_connector',
    description: 'Import a user-added MCP server into the official DSH Connectors configuration: unmount the plugin dynamic mount, write the profile patch row through the official connectors service, then remove the plugin entry.',
    parameters: {
      serverName: { type: 'string', required: true, description: 'MCP server name.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          serverName: { type: 'string', required: true },
        },
      },
      render: (args) => [{ type: 'text', text: `MCP server "${args.serverName}" imported into the official Connectors configuration.` }],
    },
    async execute(args) {
      return api.mcpImportToConnector(args);
    },
  });

  // ── 7) RPC surface for the browser half ─────────────────────────────────
  // Bundle plugins have no `harness.handle`/`host.call` (those exist only for
  // sandboxed dynamic plugins); the browser half calls the same business
  // logic over one JSON POST route. Method names match the plan exactly.
  const rpcMethods = {
    'manager.state.get': async () => api.stateGet(),
    'manager.skills.list': async () => api.skillsList(),
    'manager.groups.create': async (args) => api.groupsCreate(args),
    'manager.groups.rename': async (args) => api.groupsRename(args),
    'manager.groups.delete': async (args) => api.groupsDelete(args),
    'manager.groups.setEnabled': async (args) => api.groupsSetEnabled(args),
    'manager.groups.addSkill': async (args) => api.groupsAddSkill(args),
    'manager.groups.removeSkill': async (args) => api.groupsRemoveSkill(args),
    'manager.session.get': async (args) => api.sessionGet(args),
    'manager.session.set': async (args) => api.sessionSet(args),
    'manager.mcp.list': async () => api.mcpList(),
    'manager.mcp.toggle': async (args) => api.mcpToggle(args),
    'manager.mcp.add': async (args) => api.mcpAdd(args),
    'manager.mcp.remove': async (args) => api.mcpRemove(args),
    'manager.mcp.importToConnector': async (args) => api.mcpImportToConnector(args),
  };

  async function readJsonBody(req) {
    const chunks = [];
    let received = 0;
    for await (const chunk of req) {
      received += chunk.byteLength;
      if (received > MAX_RPC_BODY_BYTES) throw new Error('request body too large');
      chunks.push(chunk);
    }
    if (chunks.length === 0) return {};
    const text = Buffer.concat(chunks).toString('utf8');
    const parsed = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('request body must be a JSON object');
    }
    return parsed;
  }

  function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(body);
  }

  // The web server carries no origin policy of its own, while this route
  // mutates plugin state and can mount an MCP server that spawns a child
  // process. A cross-site browser POST always carries an Origin naming the
  // attacker, so any present Origin must match the request Host authority,
  // host and port. Loopback hosts are not special-cased: a page served from
  // another local port could otherwise carry an authenticated cookie into
  // this route. Requests without an Origin stay allowed for desktop and CLI
  // callers. Defense in depth: a non-loopback bind still belongs behind a
  // reverse proxy.

  /** Normalized hostname:port key; a trailing dot and the protocol default port are dropped. */
  function hostKey(hostname, port) {
    return `${hostname.toLowerCase().replace(/\.$/, '')}:${port}`;
  }

  /**
   * Key of the request Host header under the Origin protocol.
   * @param {string} protocol the parsed Origin protocol, e.g. "https:".
   * @param {string} host the raw Host header.
   * @returns {string | undefined} the normalized key, or undefined for a malformed authority.
   */
  function requestHostKey(protocol, host) {
    if (/[/?#@\s]/.test(host)) return undefined;
    let parsed;
    try {
      parsed = new URL(`${protocol}//${host}`);
    } catch {
      return undefined;
    }
    if (parsed.username !== '' || parsed.password !== '') return undefined;
    return hostKey(parsed.hostname, parsed.port);
  }

  /**
   * Whether the request may reach the method table.
   * @param {import('node:http').IncomingMessage} req the incoming request.
   * @returns {boolean} true for no Origin or an Origin matching the request Host authority.
   */
  function isAllowedOrigin(req) {
    const origin = req.headers.origin;
    if (origin === undefined || origin === '') return true;
    if (typeof origin !== 'string') return false;
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return false; // unparseable, including the literal "null"
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    // URL userinfo smuggling: http://evil.example@127.0.0.1.
    if (parsed.username !== '' || parsed.password !== '') return false;
    const host = req.headers.host;
    if (typeof host !== 'string' || host.length === 0) return false;
    return hostKey(parsed.hostname, parsed.port) === requestHostKey(parsed.protocol, host);
  }

  let webRegistered = false;
  const registerWebSurface = () => {
    if (webRegistered) return;
    const webServer = ctx.get(WEB_SERVER_KEYS[0]) ?? ctx.get(WEB_SERVER_KEYS[1]);
    if (webServer === undefined) return;
    webRegistered = true;
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: RPC_PATH,
      handler: async (req, res) => {
        if (!isAllowedOrigin(req)) {
          sendJson(res, 403, errorEnvelope(new McpError('forbidden-origin', 'cross-origin requests are not allowed')));
          return;
        }
        try {
          const body = await readJsonBody(req);
          const method = body.method;
          const handler = typeof method === 'string' ? rpcMethods[method] : undefined;
          if (handler === undefined) {
            sendJson(res, 400, errorEnvelope(new McpError('unknown-method', `unknown method ${JSON.stringify(method)}`)));
            return;
          }
          const value = await handler(body.args ?? {});
          sendJson(res, 200, { ok: true, value });
        } catch (error) {
          sendJson(res, 200, errorEnvelope(error));
        }
      },
    }), 'mcp-skill-manager: rpc route');
  };
  registerWebSurface();
  ctx.on('internal/service', (serviceName) => {
    if (WEB_SERVER_KEYS.includes(serviceName)) registerWebSurface();
    if (serviceName === 'configEditor' || serviceName === 'connectors') scheduleJournalRecovery();
  });
  scheduleJournalRecovery();

  // ── 8) apply to live agents + lifecycle wiring ──────────────────────────
  // Shadow providers and restrict layers are registered on AGENT fibers (they
  // must live as long as the agent), so they are NOT auto-disposed with this
  // plugin fiber. On plugin unload/reload (HMR) dispose them explicitly —
  // otherwise a reload would hit duplicate provider names in the agent layer.
  ctx.effect(() => () => {
    disposed = true;
    store.deactivate('plugin generation was unloaded before the operation completed');
    for (const dispose of toolDisposers) dispose();
    toolDisposers.length = 0;
    for (const { dispose } of shadowControls.values()) dispose();
    shadowControls.clear();
    for (const { disposer } of restrictDisposers.values()) disposer();
    restrictDisposers.clear();
    // User-added MCP mounts are loader entries; remove them explicitly on
    // unload so they do not outlive this plugin fiber. Pending creates are
    // cancelled and clean up their own late entry when create settles; an
    // in-flight unmount owns the shared removal and is not awaited again here.
    const removals = [];
    for (const [serverName, record] of [...ownedMounts.entries()]) {
      if (record.state === 'mounting') {
        record.cancelled = true;
        continue;
      }
      if (record.state === 'removing') {
        if (record.removal !== undefined) record.removal.catch(() => {});
        continue;
      }
      if (record.state !== 'ready') continue;
      removals.push(removeOwnedLoaderEntry(loader, record.entryId, { logger, waitForTeardown: true }).then(
        () => {
          if (ownedMounts.get(serverName) === record) ownedMounts.delete(serverName);
          if (mountedMcp.get(serverName) === record.entryId) mountedMcp.delete(serverName);
        },
        (error) => {
          logger.warn(`mcp-skill-manager: unload of "${serverName}" failed (${record.entryId}): ${String(error)}`);
        },
      ));
    }
    return Promise.all(removals).then(() => undefined);
  }, 'mcp-skill-manager: agent-layer cleanup');

  for (const agent of ctx.agents.list()) {
    applyAgentFilter(agent);
    applyMcpRestrictions(agent);
  }

  ctx.on('agent/created', ({ agent }) => {
    applyAgentFilter(agent);
    applyMcpRestrictions(agent);
  });

  ctx.on('agent/disposed', ({ agent }) => {
    shadowControls.delete(agent.id);
    restrictDisposers.delete(agent.id);
  });

  // New tools appear (server reconnects, mounts settle): retry restrict so
  // disabled servers' tools are denied as soon as they register. The
  // compare-before-apply guard in applyMcpRestrictions keeps this from
  // looping (restrict emits tools/change).
  ctx.on('tools/change', () => {
    applyMcpRestrictionsToAll();
  });

  // Startup: mount every enabled user-added server (persisted state carries
  // over sessions). Contained — a failing mount never blocks boot.
  void syncUserMcpMounts().catch((error) => {
    logger.warn(`mcp-skill-manager: initial MCP mount pass failed: ${String(error)}`);
  });
}
