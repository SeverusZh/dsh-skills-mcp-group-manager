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
 *     `/plugins/dsh-mcp-skill-manager/rpc` with body { method, args } →
 *     { ok, value } | { ok: false, error, code, fields? }.
 *
 * Lifecycle: every side effect is fiber-scoped or explicitly disposed
 * (store writes, tools.register, skills.registerProvider, webServer
 * routes, ctx.on listeners, ctx.plugin fibers, restrict disposers). No live
 * data is ever serialized: only scalar fields are extracted into fresh JSON.
 */
import { randomUUID } from 'node:crypto';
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
import { createStateStore } from './store.js';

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
/** Monotonic id per dynamic mount attempt so loaders never reuse an old entry id. */
let mountAttemptSequence = 0;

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
export function apply(ctx, config = {}) {
  // ── 1) state model & persistence ─────────────────────────────────────────
  // Plugin-owned state file (NOT settings.yaml): `<harness home>/
  // mcp-skill-manager/state.json`, removed on uninstall via postuninstall.
  const store = createStateStore({ dshHome: process.env.DSH_HOME, logger: ctx.logger });
  store.loadSync();
  const loader = ctx.loader;

  // Per-apply runtime bookkeeping (all plain data, no live objects).
  /** agent.id -> { control, dispose } of the shadow provider registration. */
  const shadowControls = new Map();
  /** agent.id -> disposer of the current tools.restrict({ deny }) layer. */
  const restrictDisposers = new Map();
  /** agent.id set while applyMcpRestrictions is running for that agent. */
  const applyingRestrictions = new Set();
  /** serverName -> mounted loader entry id (user-added servers only). */
  const mountedMcp = new Map();
  /** serverName -> in-flight mount promise (dedupes concurrent mounts). */
  const mountingMcp = new Map();
  /** serverName -> tail promise serializing mount/unmount operations for that server. */
  const mcpQueues = new Map();
  /** True once plugin unload begins; late mount results are removed. */
  let disposed = false;
  /** Serializes read-modify-write cycles so concurrent calls never interleave. */
  let writeChain = Promise.resolve();

  // ── 2) skill-catalog filtering ──────────────────────────────────────────
  function applyAgentFilter(agent) {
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
                ...(skill.whenToUse !== undefined ? { whenToUse: skill.whenToUse } : {}),
                invocation: enabled.has(name)
                  ? skill.invocation
                  : { modelInvocable: false, userInvocable: false },
                source: skill.source,
                provider: SHADOW_PROVIDER_NAME, // must equal this provider's name
                ...(skill.resourceBase !== undefined ? { resourceBase: skill.resourceBase } : {}),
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
      ctx.logger.warn(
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

  function enqueueMcpOperation(serverName, operation) {
    const previous = mcpQueues.get(serverName) ?? Promise.resolve();
    const run = previous.then(operation);
    const tail = run.then(() => undefined, () => undefined);
    mcpQueues.set(serverName, tail);
    const settle = () => {
      if (mcpQueues.get(serverName) === tail) mcpQueues.delete(serverName);
    };
    void tail.then(settle, settle);
    return run;
  }

  function isMissingLoaderEntryError(error, entryId) {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes(`cannot resolve entry ${entryId}`) || message.includes(`unknown loader entry ${entryId}`);
  }

  function loaderEntryFiber(entryId) {
    try {
      if (typeof loader.entries !== 'function') return undefined;
      for (const entry of loader.entries()) {
        if (entry?.options?.id === entryId) return entry.fiber;
      }
    } catch {}
    return undefined;
  }

  /** Remove one owned entry for sync-void, throwing, and promise-returning loaders. */
  async function removeLoaderEntry(entryId) {
    const fiber = loaderEntryFiber(entryId);
    try {
      await loader.remove(entryId);
    } catch (error) {
      if (isMissingLoaderEntryError(error, entryId)) return;
      throw error;
    }
    if (fiber !== undefined && fiber !== null && typeof fiber.await === 'function') {
      try { await fiber.await(); } catch {}
    }
  }

  function mountMcpServer(server) {
    if (disposed) return Promise.resolve();
    if (mountedMcp.has(server.serverName)) return Promise.resolve();
    const active = mountingMcp.get(server.serverName);
    if (active !== undefined) return active;
    const serverName = server.serverName;
    const operation = enqueueMcpOperation(serverName, async () => {
      if (disposed) return;
      if (mountedMcp.has(serverName)) return;
      const latest = mcpServerByName(store.get(), serverName);
      if (latest === undefined || !latest.addedByUser || !latest.enabled) return;
      if (isProfileServer(serverName)) {
        ctx.logger.warn(`mcp-skill-manager: "${serverName}" is already a profile-configured server; not mounting a duplicate`);
        return;
      }
      const entryId = `${MCP_ENTRY_PREFIX}${serverName}-${++mountAttemptSequence}`;
      try {
        await loader.create({ id: entryId, name: MCP_PLUGIN_NAME, config: mcpClientConfig(latest) });
      } catch (error) {
        // failOnStartupError: false keeps a failed connection from killing the
        // entry; contain any setup rejection (e.g. duplicate serverName) so the
        // manager keeps working and the error is visible in logs.
        ctx.logger.warn(`mcp-skill-manager: mount of "${serverName}" failed: ${String(error)}`);
        return;
      }
      const current = mcpServerByName(store.get(), serverName);
      if (disposed || current === undefined || !current.addedByUser || !current.enabled) {
        try {
          await removeLoaderEntry(entryId);
        } catch (error) {
          ctx.logger.warn(`mcp-skill-manager: unload of "${serverName}" failed (${entryId}): ${String(error)}`);
          mountedMcp.set(serverName, entryId);
        }
        return;
      }
      mountedMcp.set(serverName, entryId);
    });
    mountingMcp.set(serverName, operation);
    const settle = () => {
      if (mountingMcp.get(serverName) === operation) mountingMcp.delete(serverName);
    };
    void operation.then(settle, settle);
    return operation;
  }

  function unmountMcpServer(serverName) {
    return enqueueMcpOperation(serverName, async () => {
      if (disposed) return { ok: true };
      const entryId = mountedMcp.get(serverName);
      if (entryId === undefined) return { ok: true };
      try {
        await removeLoaderEntry(entryId);
      } catch (error) {
        ctx.logger.warn(`mcp-skill-manager: unmount of "${serverName}" failed (${entryId}): ${String(error)}`);
        return { ok: false, error };
      }
      if (mountedMcp.get(serverName) === entryId) mountedMcp.delete(serverName);
      return { ok: true };
    });
  }

  async function syncUserMcpMounts() {
    const names = store.get().mcp
      .filter((server) => server.addedByUser)
      .map((server) => server.serverName);
    for (const serverName of names) {
      if (disposed) return;
      const latest = mcpServerByName(store.get(), serverName);
      if (latest === undefined || !latest.addedByUser) {
        await unmountMcpServer(serverName);
        continue;
      }
      if (latest.enabled) await mountMcpServer(latest);
      else await unmountMcpServer(serverName);
    }
    if (disposed) return;
    for (const serverName of new Set([...mountedMcp.keys(), ...mountingMcp.keys()])) {
      if (disposed) return;
      const latest = mcpServerByName(store.get(), serverName);
      if (latest === undefined || !latest.addedByUser || !latest.enabled) {
        await unmountMcpServer(serverName);
      }
    }
  }

  // ── 5) shared business logic (tools + RPC) ───────────────────────────────
  /** Serialize one read-modify-write cycle; failures never poison the chain. */
  function withWriteLock(task) {
    const run = writeChain.then(task, task);
    writeChain = run.catch(() => {});
    return run;
  }

  /** Re-apply every dynamic effect after a state change. */
  function applyStateEffects() {
    refreshSkillCatalogs();
    applyMcpRestrictionsToAll();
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

  /** Session ids with a live agent; agent.id === sessionId. */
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
      requireLiveSession(sessionId);
      await withWriteLock(async () => {
        const state = store.get();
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
        await store.update({ sessions });
        refreshSkillCatalogFor(sessionId);
      });
      return api.sessionGet({ sessionId });
    },
    async groupsCreate(args) {
      const nameArg = typeof args?.name === 'string' ? args.name.trim() : '';
      if (nameArg.length === 0) {
        throw new McpError('invalid-args', 'group name must be a non-empty string', {
          name: receivedField(args?.name),
        });
      }
      const id = randomUUID();
      await withWriteLock(async () => {
        const state = store.get();
        await store.update({ groups: [...state.groups, { id, name: nameArg, enabled: true, skills: [] }] });
        applyStateEffects();
      });
      return { id };
    },
    async groupsRename(args) {
      const { id } = args ?? {};
      const nameArg = typeof args?.name === 'string' ? args.name.trim() : '';
      if (typeof id !== 'string' || nameArg.length === 0) {
        throw new McpError('invalid-args', 'rename requires { id, name }', {
          ...(typeof id !== 'string' ? { id: receivedField(id) } : {}),
          ...(nameArg.length === 0 ? { name: receivedField(args?.name) } : {}),
        });
      }
      await withWriteLock(async () => {
        const state = store.get();
        requireGroup(state, id);
        await store.update({
          groups: state.groups.map((group) => (group.id === id ? { ...group, name: nameArg } : group)),
        });
        applyStateEffects();
      });
      return { id, name: nameArg };
    },
    async groupsDelete(args) {
      const { id } = args ?? {};
      if (typeof id !== 'string') {
        throw new McpError('invalid-args', 'delete requires { id }', { id: receivedField(id) });
      }
      await withWriteLock(async () => {
        const state = store.get();
        requireGroup(state, id);
        await store.update({ groups: state.groups.filter((group) => group.id !== id) });
        applyStateEffects();
      });
      return { id };
    },
    async groupsSetEnabled(args) {
      const { id, enabled } = args ?? {};
      if (typeof id !== 'string' || typeof enabled !== 'boolean') {
        throw new McpError('invalid-args', 'setEnabled requires { id, enabled: boolean }', {
          ...(typeof id !== 'string' ? { id: receivedField(id) } : {}),
          ...(typeof enabled !== 'boolean' ? { enabled: receivedField(enabled) } : {}),
        });
      }
      await withWriteLock(async () => {
        const state = store.get();
        requireGroup(state, id);
        await store.update({
          groups: state.groups.map((group) => (group.id === id ? { ...group, enabled } : group)),
        });
        applyStateEffects();
      });
      return { id, enabled };
    },
    async groupsAddSkill(args) {
      const { id } = args ?? {};
      const names = Array.isArray(args?.skills)
        ? args.skills.filter((s) => typeof s === 'string' && s.length > 0)
        : typeof args?.skill === 'string' && args.skill.length > 0
          ? [args.skill]
          : [];
      if (typeof id !== 'string' || names.length === 0) {
        throw new McpError('invalid-args', 'addSkill requires { id, skill } or { id, skills: [...] }', {
          ...(typeof id !== 'string' ? { id: receivedField(id) } : {}),
          ...(names.length === 0 ? { skills: receivedField(args?.skills ?? args?.skill) } : {}),
        });
      }
      // Batch: ONE write + ONE catalog invalidation for N names (the client
      // used to send one RPC per skill, which was slow over HTTP).
      // Echo the post-operation group membership so callers (and the tool
      // output schema below) get a confirmation payload, not an empty object.
      const skills = await withWriteLock(async () => {
        const next = addSkillsToGroup(store.get(), id, names);
        if (next !== store.get()) {
          await store.update({ groups: next.groups });
          applyStateEffects();
        }
        return requireGroup(store.get(), id).skills;
      });
      return { id, skills: [...skills] };
    },
    async groupsRemoveSkill(args) {
      const { id } = args ?? {};
      const names = Array.isArray(args?.skills)
        ? args.skills.filter((s) => typeof s === 'string' && s.length > 0)
        : typeof args?.skill === 'string' && args.skill.length > 0
          ? [args.skill]
          : [];
      if (typeof id !== 'string' || names.length === 0) {
        throw new McpError('invalid-args', 'removeSkill requires { id, skill } or { id, skills: [...] }', {
          ...(typeof id !== 'string' ? { id: receivedField(id) } : {}),
          ...(names.length === 0 ? { skills: receivedField(args?.skills ?? args?.skill) } : {}),
        });
      }
      // Echo the post-operation group membership (mirrors groupsAddSkill).
      const skills = await withWriteLock(async () => {
        const next = removeSkillsFromGroup(store.get(), id, names);
        if (next !== store.get()) {
          await store.update({ groups: next.groups });
          applyStateEffects();
        }
        return requireGroup(store.get(), id).skills;
      });
      return { id, skills: [...skills] };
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
          live: mountedMcp.has(server.serverName),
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
          ...(typeof enabled !== 'boolean' ? { enabled: receivedField(enabled) } : {}),
        });
      }
      await withWriteLock(async () => {
        const state = store.get();
        const server = mcpServerByName(state, serverName);
        if (server === undefined) {
          const profileCfg = profileServerConfig(serverName);
          if (profileCfg === undefined) {
            throw new McpError('not-found', `MCP server "${serverName}" is not known`, { serverName });
          }
          // Profile server without a state entry: create one (transport from
          // the loader config) so the flag persists across sessions.
          await store.update({
            mcp: [...state.mcp, {
              serverName,
              transport: profileCfg.transport,
              ...(profileCfg.command !== undefined ? { command: profileCfg.command } : {}),
              ...(profileCfg.url !== undefined ? { url: profileCfg.url } : {}),
              enabled,
              addedByUser: false,
            }],
          });
        } else {
          if (server.addedByUser && !enabled) {
            const detached = await unmountMcpServer(serverName);
            if (!detached.ok) {
              const reason = detached.error instanceof Error ? detached.error.message : String(detached.error);
              throw new McpError('refused', `MCP server "${serverName}" could not be detached: ${reason}`, { serverName });
            }
          }
          await store.update({
            mcp: state.mcp.map((m) => (m.serverName === serverName ? { ...m, enabled } : m)),
          });
          if (server.addedByUser && enabled) await mountMcpServer({ ...server, enabled });
        }
        applyStateEffects();
      });
      return { serverName, enabled };
    },
    async mcpAdd(args) {
      const input = validateMcpServerInput(args ?? {});
      await withWriteLock(async () => {
        const state = store.get();
        if (mcpServerByName(state, input.serverName) !== undefined) {
          throw new McpError('invalid-args', `MCP server "${input.serverName}" is already managed`, {
            serverName: input.serverName,
          });
        }
        if (isProfileServer(input.serverName)) {
          throw new McpError('invalid-args', `MCP server "${input.serverName}" is already configured in the profile`, {
            serverName: input.serverName,
          });
        }
        const server = { ...input, enabled: true, addedByUser: true };
        await store.update({ mcp: [...state.mcp, server] });
        await mountMcpServer(server);
        applyStateEffects();
      });
      return { serverName: input.serverName };
    },
    async mcpRemove(args) {
      const { serverName } = args ?? {};
      if (typeof serverName !== 'string' || !isValidServerName(serverName)) {
        throw new McpError('invalid-args', 'remove requires { serverName }', {
          serverName: receivedField(serverName),
        });
      }
      await withWriteLock(async () => {
        const state = store.get();
        requireUserServer(state, serverName);
        const detached = await unmountMcpServer(serverName);
        if (!detached.ok) {
          const reason = detached.error instanceof Error ? detached.error.message : String(detached.error);
          throw new McpError('refused', `MCP server "${serverName}" could not be detached: ${reason}`, { serverName });
        }
        await store.update({ mcp: state.mcp.filter((m) => m.serverName !== serverName) });
        applyStateEffects();
      });
      return { serverName };
    },
    async mcpImportToConnector(args) {
      const { serverName } = args ?? {};
      if (typeof serverName !== 'string' || !isValidServerName(serverName)) {
        throw new McpError('invalid-args', 'importToConnector requires { serverName }', {
          serverName: receivedField(serverName),
        });
      }
      await withWriteLock(async () => {
        const state = store.get();
        const server = mcpServerByName(state, serverName);
        if (server === undefined) {
          throw new McpError('not-found', `MCP server "${serverName}" is not managed by this plugin`, { serverName });
        }
        if (!server.addedByUser) {
          throw new McpError(
            'invalid-args',
            `MCP server "${serverName}" is profile-configured and cannot be imported into the official Connectors configuration`,
            { serverName },
          );
        }
        const connectors = ctx.get('connectors');
        if (
          connectors === undefined || connectors === null
          || typeof connectors.watchServers !== 'function'
          || typeof connectors.saveServer !== 'function'
          || typeof connectors.setServerEnabled !== 'function'
          || typeof connectors.removeServer !== 'function'
        ) {
          throw new McpError('unavailable', 'the official Connectors service is unavailable', { serverName });
        }
        const listing = await readConnectorListing(connectors, serverName);
        const draft = connectorImportDraft(server);
        const rowId = `mcp-server-${serverName}`;
        const findOfficialRow = (rows) => {
          if (!Array.isArray(rows)) return undefined;
          return rows.find((row) => row !== null && typeof row === 'object' && row.id === rowId)
            ?? rows.find((row) => row !== null && typeof row === 'object' && row.name === serverName);
        };
        const hadOfficialRow = findOfficialRow(listing.servers) !== undefined;
        const detached = await unmountMcpServer(serverName);
        if (!detached.ok) {
          const reason = detached.error instanceof Error ? detached.error.message : String(detached.error);
          throw new McpError('refused', `MCP server "${serverName}" could not be detached before import: ${reason}`, { serverName });
        }
        try {
          await connectors.saveServer(draft, listing.revision);
        } catch (error) {
          const mapped = mapConnectorError(error, serverName);
          let residual = false;
          let residualId = rowId;
          if (mapped.code !== 'conflict') {
            try {
              const check = await readConnectorListing(connectors, serverName);
              const leftover = hadOfficialRow ? undefined : findOfficialRow(check.servers);
              if (leftover !== undefined) {
                residualId = typeof leftover.id === 'string' && leftover.id.length > 0 ? leftover.id : rowId;
                try {
                  await connectors.removeServer(residualId, check.revision);
                } catch (cleanupError) {
                  ctx.logger.warn(`mcp-skill-manager: cleanup of official connector "${serverName}" failed: ${String(cleanupError)}`);
                  residual = true;
                }
              }
            } catch (checkError) {
              ctx.logger.warn(`mcp-skill-manager: could not inspect the official connector row "${serverName}" after a failed import: ${String(checkError)}`);
              residual = true;
            }
          }
          if (residual) throw connectorResidualError(mapped, residualId);
          if (server.enabled) {
            await mountMcpServer(server);
            applyStateEffects();
          }
          throw mapped;
        }
        if (!server.enabled) {
          try {
            const fresh = await readConnectorListing(connectors, serverName);
            await connectors.setServerEnabled(rowId, false, fresh.revision);
          } catch (error) {
            const mapped = mapConnectorError(error, serverName);
            let residual = false;
            try {
              const latest = await readConnectorListing(connectors, serverName);
              await connectors.removeServer(rowId, latest.revision);
            } catch (rollbackError) {
              ctx.logger.warn(`mcp-skill-manager: rollback of official connector "${serverName}" failed: ${String(rollbackError)}`);
              residual = true;
            }
            if (residual) throw connectorResidualError(mapped, rowId);
            throw mapped;
          }
        }
        await store.update({ mcp: state.mcp.filter((m) => m.serverName !== serverName) });
        applyStateEffects();
      });
      return { serverName };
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
      ...(definition.output !== undefined
        ? { output: { ...definition.output, schema: valueSchema(definition.output.schema) } }
        : {}),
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
  });

  // ── 8) apply to live agents + lifecycle wiring ──────────────────────────
  // Shadow providers and restrict layers are registered on AGENT fibers (they
  // must live as long as the agent), so they are NOT auto-disposed with this
  // plugin fiber. On plugin unload/reload (HMR) dispose them explicitly —
  // otherwise a reload would hit duplicate provider names in the agent layer.
  ctx.effect(() => () => {
    disposed = true;
    for (const dispose of toolDisposers) dispose();
    toolDisposers.length = 0;
    for (const { dispose } of shadowControls.values()) dispose();
    shadowControls.clear();
    for (const { disposer } of restrictDisposers.values()) disposer();
    restrictDisposers.clear();
    // User-added MCP mounts are loader entries; remove them explicitly on
    // unload so they do not outlive this plugin fiber. Keep failed entries
    // tracked so a retry can still reach the live mount.
    const removals = [];
    for (const [serverName, entryId] of [...mountedMcp.entries()]) {
      removals.push(removeLoaderEntry(entryId).then(
        () => {
          if (mountedMcp.get(serverName) === entryId) mountedMcp.delete(serverName);
        },
        (error) => {
          ctx.logger.warn(`mcp-skill-manager: unload of "${serverName}" failed (${entryId}): ${String(error)}`);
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
    ctx.logger.warn(`mcp-skill-manager: initial MCP mount pass failed: ${String(error)}`);
  });
}
