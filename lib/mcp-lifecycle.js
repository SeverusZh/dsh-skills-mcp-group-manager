/**
 * Shared ownership helpers for dynamic MCP loader entries.
 *
 * Cordis loader contract (0.3.0-rc.4 and 0.4.0-alpha.1):
 *  - `loader.create()` resolves with the entry id before the entry's fiber is
 *    ready; import or plugin-apply failures can resolve without a usable fiber.
 *  - `loader.remove()` is synchronous and returns void; the entry's fiber
 *    teardown is asynchronous and runs after the entry has been detached.
 *  - HMR may evaluate this module again, so ownership state that must outlive
 *    one module instance lives on globalThis.
 */

const SEQUENCE_KEY = Symbol.for('dsh-skills-mcp-manager.mount-attempt-sequence.v1');
const OWNER_KEY = Symbol.for('dsh-skills-mcp-manager.mcp-loader-owners.v1');

function globalCounter() {
  let counter = globalThis[SEQUENCE_KEY];
  if (counter === undefined) {
    counter = 0;
    Object.defineProperty(globalThis, SEQUENCE_KEY, {
      value: counter,
      configurable: true,
      enumerable: false,
      writable: true,
    });
  }
  return counter;
}

/** Generate a process-wide unique dynamic entry id, even across module reloads. */
export function nextMountEntryId(serverName) {
  const next = globalCounter() + 1;
  globalThis[SEQUENCE_KEY] = next;
  return `msm-mcp-${serverName}-${next}`;
}

function ownerRegistry() {
  let registry = globalThis[OWNER_KEY];
  if (!(registry instanceof WeakMap)) {
    registry = new WeakMap();
    Object.defineProperty(globalThis, OWNER_KEY, {
      value: registry,
      configurable: true,
      enumerable: false,
      writable: false,
    });
  }
  return registry;
}

function recordsFor(loader) {
  const registry = ownerRegistry();
  let records = registry.get(loader);
  if (records === undefined) {
    records = new Map();
    registry.set(loader, records);
  }
  return records;
}

/** Locate one loader entry by exact owned id. */
export function findLoaderEntry(loader, entryId) {
  try {
    if (loader === null || loader === undefined || typeof loader.entries !== 'function') return undefined;
    for (const entry of loader.entries()) {
      if (entry?.options?.id === entryId) return entry;
    }
  } catch {
    /* a loader whose entry list is unavailable cannot prove readiness */
  }
  return undefined;
}

export function isMissingLoaderEntryError(error, entryId) {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(`cannot resolve entry ${entryId}`) || message.includes(`unknown loader entry ${entryId}`);
}

function raceWithSignal(promise, signal) {
  if (signal === undefined || signal === null) return Promise.resolve(promise);
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('operation aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('operation aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Wait until a created loader entry owns a settled, active fiber.
 *
 * Rejects when the entry was never created, has no fiber (import failure), the
 * fiber reports a failed/removed state, or the caller's signal aborts.
 */
export async function waitForLoaderEntryReady(loader, entryId, options = {}) {
  const initial = findLoaderEntry(loader, entryId);
  if (initial === undefined) throw new Error(`loader entry ${entryId} was not created`);
  const fiber = initial.fiber;
  if (fiber === undefined || fiber === null) throw new Error(`loader entry ${entryId} has no running fiber`);
  if (fiber.state !== 2 && typeof fiber.await === 'function') {
    await raceWithSignal(Promise.resolve().then(() => fiber.await()), options.signal);
  }
  if (initial !== undefined) {
    const stillPresent = findLoaderEntry(loader, entryId);
    if (stillPresent === undefined) throw new Error(`loader entry ${entryId} disappeared during startup`);
  }
  if (fiber.state !== undefined && fiber.state !== 2) {
    throw new Error(`loader entry ${entryId} is not active (state ${String(fiber.state)})`);
  }
  return fiber;
}

/** True when an unmount/removal of this exact owned entry is already waiting. */
export function isEntryRemovalInFlight(loader, entryId) {
  const record = recordsFor(loader).get(entryId);
  return record !== undefined && record.baseStatus === 'pending';
}

/**
 * Remove one exact owned loader entry. Concurrent callers share one
 * `loader.remove` invocation and one captured fiber teardown.
 *
 * `waitForTeardown: false` returns once the entry is detached; the teardown
 * remains tracked and its failure is logged. Missing entries count as removed
 * so an RPC retry can finish clearing stale state.
 */
export function removeOwnedLoaderEntry(loader, entryId, options = {}) {
  const logger = options.logger;
  const waitForTeardown = options.waitForTeardown !== false;
  const records = recordsFor(loader);
  let record = records.get(entryId);
  if (record === undefined) {
    const entry = findLoaderEntry(loader, entryId);
    const fiber = entry?.fiber;
    record = {
      baseStatus: 'pending',
      basePromise: undefined,
      teardownPromise: undefined,
      teardownStarted: false,
    };
    records.set(entryId, record);
    record.basePromise = (async () => {
      try {
        const outcome = loader.remove(entryId);
        if (outcome !== undefined && outcome !== null && typeof outcome.then === 'function') {
          await outcome;
        }
        record.baseStatus = 'removed';
        if (fiber !== undefined && fiber !== null && typeof fiber.await === 'function') {
          record.teardownStarted = true;
          const teardown = Promise.resolve().then(() => fiber.await());
          record.teardownPromise = teardown;
          teardown.catch((error) => {
            logger?.warn?.(`mcp-skill-manager: teardown of "${entryId}" failed: ${String(error)}`);
          });
        }
      } catch (error) {
        if (isMissingLoaderEntryError(error, entryId)) {
          record.baseStatus = 'removed';
          return;
        }
        records.delete(entryId);
        throw error;
      }
    })();
  }
  const base = record.basePromise;
  const teardown = () => record.teardownPromise;
  const awaitTeardown = async () => {
    const pending = teardown();
    if (pending === undefined) return;
    try {
      await pending;
    } catch (error) {
      if (records.get(entryId) === record) records.delete(entryId);
      throw error;
    }
  };
  if (!waitForTeardown) {
    return base.then(() => undefined);
  }
  return base.then(awaitTeardown).catch((error) => {
    if (record.baseStatus !== 'pending' && records.get(entryId) === record && record.baseStatus !== 'removed') {
      records.delete(entryId);
    }
    throw error;
  });
}
