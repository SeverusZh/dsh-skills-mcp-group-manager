/**
 * dsh-mcp-skill-manager — dedicated state store.
 *
 * The user asked for group/MCP state to live OUTSIDE `settings.yaml`, in a
 * plugin-owned location that is removed together with the plugin on
 * uninstall. This module persists state to:
 *
 *   `<harness home>/mcp-skill-manager/state.json`
 *
 * (`<harness home>` = `$DSH_HOME` or `~/.dsh`). Writes are atomic
 * (temp file + rename) and serialized through a promise chain; reads fall
 * back to the empty state on missing or corrupt files. The whole directory
 * is plugin-owned, so uninstalling the plugin (which runs the package's
 * `postuninstall` script, `scripts/cleanup.mjs`) removes the data with it.
 *
 * The store exposes the same surface the host half used on the settings
 * scope — `get()` / `update(patch)` — plus `load()` for startup.
 */
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  acquireStateGeneration,
  claimStateGeneration,
  commitGenerationState,
  deactivateStateGeneration,
  getGenerationState,
  isGenerationActive,
  setLoadedGenerationState,
  staleGenerationError,
} from './state-coordinator.js';

/** Resolve the plugin-owned state directory under the harness home. */
export function resolveStateDir(dshHome) {
  const home = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh');
  return join(home, 'mcp-skill-manager');
}

/** Normalize an untrusted parsed document into the state shape. */
export function normalizeState(raw) {
  const groups = Array.isArray(raw?.groups)
    ? raw.groups.filter((g) => g !== null && typeof g === 'object'
      && typeof g.id === 'string' && typeof g.name === 'string'
      && typeof g.enabled === 'boolean' && Array.isArray(g.skills)
      && g.skills.every((s) => typeof s === 'string'))
    : [];
  const mcp = Array.isArray(raw?.mcp)
    ? raw.mcp.filter((m) => m !== null && typeof m === 'object'
      && typeof m.serverName === 'string'
      && (m.transport === 'stdio' || m.transport === 'streamable-http')
      && typeof m.enabled === 'boolean' && typeof m.addedByUser === 'boolean')
    : [];
  const sessions = {};
  if (raw?.sessions !== null && typeof raw?.sessions === 'object' && !Array.isArray(raw.sessions)) {
    for (const [sessionId, entry] of Object.entries(raw.sessions)) {
      if (entry === null || typeof entry !== 'object' || !Array.isArray(entry.enabledGroupIds)) continue;
      sessions[sessionId] = {
        enabledGroupIds: entry.enabledGroupIds.filter((id) => typeof id === 'string' && id.length > 0),
      };
    }
  }
  return { groups, mcp, sessions };
}

/**
 * Create the state store.
 * @param options.dshHome - explicit harness home (tests pass a temp dir).
 * @param options.logger - optional `{ warn, error }` logger (defaults to console).
 */
export function createStateStore({ dshHome, logger = console } = {}) {
  const dir = resolveStateDir(dshHome);
  const file = join(dir, 'state.json');
  const generation = acquireStateGeneration({ file, dir, logger });

  /**
   * Load state from disk SYNCHRONOUSLY (idempotent; safe to call once at
   * startup). The host plugin's apply() must stay synchronous — Cordis
   * treats a prototype-bearing function as a constructor and ignores its
   * returned promise, so an async apply would turn any post-await throw
   * into an unhandled rejection that crashes the whole dsh process.
   */
  function loadSync() {
    let state;
    try {
      state = normalizeState(JSON.parse(readFileSync(file, 'utf8')));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.warn?.(`mcp-skill-manager: state file unreadable (${file}): ${String(error)}; starting empty`);
      }
      state = { groups: [], mcp: [], sessions: {} };
    }
    if (isGenerationActive(generation)) setLoadedGenerationState(generation, state);
    return state;
  }

  /** Load state from disk (async variant; kept for tests and tooling). */
  async function load() {
    let state;
    try {
      const raw = await readFile(file, 'utf8');
      state = normalizeState(JSON.parse(raw));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.warn?.(`mcp-skill-manager: state file unreadable (${file}): ${String(error)}; starting empty`);
      }
      state = { groups: [], mcp: [], sessions: {} };
    }
    if (isGenerationActive(generation)) setLoadedGenerationState(generation, state);
    return state;
  }

  /** Current committed state for this path (plain data; callers must not mutate it). */
  function get() {
    return getGenerationState(generation);
  }

  /**
   * Serialized read-modify-write on the latest committed state across every
   * plugin generation sharing this file. Write failures reject and leave the
   * previous committed state intact.
   */
  function mutate(mutator, options) {
    return commitGenerationState(generation, mutator, options);
  }

  function assertActive(message) {
    if (!isGenerationActive(generation)) throw staleGenerationError(message);
  }

  function isCurrent() {
    return isGenerationActive(generation);
  }

  function deactivate(reason = 'plugin generation was unloaded before the operation completed') {
    deactivateStateGeneration(generation, reason);
  }

  function claimGeneration() {
    return claimStateGeneration(generation);
  }

  function waitForCommits() {
    return generation.coordinator.commitTail;
  }

  /** Merge a patch into the latest committed state and persist atomically. */
  async function update(patch) {
    const result = await mutate((state) => ({ nextState: { ...state, ...patch } }));
    return result.state;
  }

  /** Replace the whole state and persist atomically. */
  async function replace(next) {
    const normalized = normalizeState(next);
    const result = await mutate(() => ({ nextState: normalized }));
    return result.state;
  }

  /** Force-write the current committed state; failures reject visibly. */
  async function persist() {
    const result = await mutate((state) => ({ nextState: { ...state } }), { force: true });
    return result.state;
  }

  return {
    load,
    loadSync,
    get,
    update,
    replace,
    persist,
    mutate,
    assertActive,
    isCurrent,
    deactivate,
    claimGeneration,
    waitForCommits,
    generationId: generation.id,
    signal: generation.signal,
    dir,
    file,
  };
}
