/**
 * Process-local coordination for plugin state files.
 *
 * Every apply() generation of the plugin owns one store bound to the same
 * `state.json` path. HMR (or a second apply in the same process) creates a new
 * generation while requests from the previous generation may still be in
 * flight. This module serializes state commits per file across those
 * generations and makes sure a retired generation can no longer write.
 *
 * Coordination is deliberately process-local: atomic temp-file + rename keeps
 * the file intact against crashes and concurrent external readers, while
 * cross-process last-writer-wins is unchanged and not a supported lock.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { McpError } from './errors.js';

const REGISTRY_KEY = Symbol.for('dsh-skills-mcp-manager.state-coordinators.v1');

/** Structured error for operations started by a replaced/unloaded generation. */
export function staleGenerationError(message = 'plugin generation was unloaded or replaced before the operation completed') {
  return new McpError('stale-generation', message, {});
}

function emptyState() {
  return { groups: [], mcp: [], sessions: {} };
}

function registry() {
  let map = globalThis[REGISTRY_KEY];
  if (!(map instanceof Map)) {
    map = new Map();
    Object.defineProperty(globalThis, REGISTRY_KEY, {
      value: map,
      configurable: true,
      enumerable: false,
      writable: false,
    });
  }
  return map;
}

function coordinatorFor(file, dir, logger) {
  const map = registry();
  let coordinator = map.get(file);
  if (coordinator === undefined) {
    coordinator = {
      file,
      dir,
      state: emptyState(),
      commitTail: Promise.resolve(),
      writeSequence: 0,
      generationCounter: 0,
      active: null,
      logger,
    };
    map.set(file, coordinator);
  } else {
    coordinator.dir = dir;
    if (logger !== undefined) coordinator.logger = logger;
  }
  return coordinator;
}

/** Create the generation token owned by one state store / plugin apply. */
export function acquireStateGeneration({ file, dir, logger }) {
  const coordinator = coordinatorFor(file, dir, logger);
  coordinator.generationCounter += 1;
  const abortController = new AbortController();
  const generation = {
    id: coordinator.generationCounter,
    coordinator,
    logger,
    active: true,
    abortController,
    signal: abortController.signal,
  };
  const previous = coordinator.active;
  if (previous === null || !previous.active) {
    coordinator.active = generation;
  }
  return generation;
}

/** Make this generation the current owner of its state file. */
export function claimStateGeneration(generation) {
  const coordinator = generation.coordinator;
  if (!generation.active) return generation;
  const previous = coordinator.active;
  if (previous !== null && previous !== generation && previous.active) {
    previous.active = false;
    previous.abortController.abort(staleGenerationError('plugin generation was replaced by a newer generation'));
  }
  coordinator.active = generation;
  return generation;
}

/** True while this generation is the current owner of its state file. */
export function isGenerationActive(generation) {
  return generation.active && generation.coordinator.active === generation;
}

/** Mark a generation inactive and abort its pending waits. */
export function deactivateStateGeneration(generation, reason) {
  if (!generation.active && generation.coordinator.active !== generation) return;
  generation.active = false;
  generation.abortController.abort(staleGenerationError(reason));
  if (generation.coordinator.active === generation) generation.coordinator.active = null;
}

/** Latest committed state for this path (shared across generations). */
export function getGenerationState(generation) {
  return generation.coordinator.state;
}

/** Install state read from disk by the active generation. */
export function setLoadedGenerationState(generation, state) {
  if (!isGenerationActive(generation)) {
    throw staleGenerationError('stale generation cannot load state');
  }
  generation.coordinator.state = state;
  return state;
}

/**
 * Run a serialized read-modify-write on the latest committed state.
 *
 * The mutator receives the authoritative current state inside the per-file
 * commit queue and returns `{ nextState, value }` (omit `nextState` to skip
 * writing). It must stay synchronous and side-effect-free: external I/O such
 * as loader or connector calls must never run under this lock.
 */
export function commitGenerationState(generation, mutator, options = {}) {
  const coordinator = generation.coordinator;
  const run = coordinator.commitTail.then(async () => {
    if (!isGenerationActive(generation)) throw staleGenerationError();
    const current = coordinator.state ?? emptyState();
    const outcome = await mutator(current);
    if (outcome === undefined || outcome === null || outcome.nextState === undefined) {
      return { changed: false, value: outcome?.value, state: current };
    }
    const nextState = outcome.nextState;
    const force = options.force === true;
    if (!force && nextState === current) {
      return { changed: false, value: outcome.value, state: current };
    }
    if (!isGenerationActive(generation)) throw staleGenerationError();
    const snapshot = JSON.stringify(nextState, null, 2);
    coordinator.writeSequence += 1;
    const tmp = join(coordinator.dir, `.state.${process.pid}.${generation.id}.${coordinator.writeSequence}.${randomUUID()}.tmp`);
    let tempExists = false;
    try {
      await mkdir(coordinator.dir, { recursive: true });
      await writeFile(tmp, snapshot, 'utf8');
      tempExists = true;
      if (!isGenerationActive(generation)) throw staleGenerationError();
      await rename(tmp, coordinator.file);
      tempExists = false;
      coordinator.state = nextState;
      if (!isGenerationActive(generation)) {
        return { changed: true, value: outcome.value, state: nextState, stale: true };
      }
      return { changed: true, value: outcome.value, state: nextState };
    } catch (error) {
      if (tempExists) await unlink(tmp).catch(() => {});
      if (error?.code === 'stale-generation') throw error;
      const message = error instanceof Error ? error.message : String(error);
      (generation.logger ?? coordinator.logger)?.error?.(`mcp-skill-manager: state write failed (${coordinator.file}): ${String(error)}`);
      const wrapped = new McpError('write-failed', `failed to persist plugin state: ${message}`, {});
      wrapped.cause = error;
      throw wrapped;
    }
  });
  coordinator.commitTail = run.then(() => undefined, () => undefined);
  return run;
}
