/**
 * Deterministic cross-generation races for the MCP lifecycle and persistence.
 *
 * The loader fixture gates create/remove/teardown precisely; every input goes
 * through the public manager_* tools. No wall-clock sleeps are used for the
 * ordering itself.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/index.js';

const HOST_URL = new URL('../lib/index.js', import.meta.url);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(predicate, label, attempts = 2000) {
  for (let index = 0; index < attempts; index += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function settleTurns(count = 12) {
  for (let index = 0; index < count; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function withTimeout(promise, label, ms = 2000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function background(factory) {
  const record = { status: 'pending', value: undefined, error: undefined };
  record.promise = Promise.resolve().then(factory).then(
    (value) => { record.status = 'fulfilled'; record.value = value; return record; },
    (error) => { record.status = 'rejected'; record.error = error; return record; },
  );
  return record;
}

function serverEntry(serverName, enabled = true) {
  return {
    serverName,
    transport: 'stdio',
    command: `cmd-${serverName}`,
    args: [],
    env: {},
    enabled,
    addedByUser: true,
  };
}

async function writeInitialState(home, mcp) {
  const dir = join(home, 'mcp-skill-manager');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'state.json'), `${JSON.stringify({ groups: [], sessions: {}, mcp }, null, 2)}\n`, 'utf8');
}

async function readDisk(home) {
  return JSON.parse(await readFile(join(home, 'mcp-skill-manager', 'state.json'), 'utf8'));
}

const mcpSummary = (state) => (state.mcp ?? []).map((entry) => [entry.serverName, entry.enabled]);

function makeHarness(options = {}) {
  const harness = {
    entries: new Map(),
    fibers: new Map(),
    creates: [],
    removes: [],
    events: [],
    warnings: [],
    errors: [],
    activeTools: new Map(),
    createGates: [],
    teardownGates: [],
    options,
    connectors: options.connectors,
  };
  const makeFiber = (entry) => {
    const asyncTeardown = typeof options.asyncTeardown === 'function' && options.asyncTeardown(entry, harness);
    const awaitError = typeof options.fiberAwaitError === 'function' ? options.fiberAwaitError(entry, harness) : undefined;
    const fiber = {
      id: entry.id,
      state: 0,
      detached: false,
      awaitCalls: 0,
      async await() {
        fiber.awaitCalls += 1;
        harness.events.push(`fiber-await-start:${entry.id}`);
        if (awaitError !== undefined) {
          harness.events.push(`fiber-await-error:${entry.id}`);
          throw awaitError;
        }
        if (fiber.detached && asyncTeardown) {
          const gate = deferred();
          harness.teardownGates.push({ id: entry.id, entry, release: gate.resolve });
          harness.events.push(`fiber-await-pending:${entry.id}`);
          await gate.promise;
          harness.events.push(`fiber-await-released:${entry.id}`);
        }
        fiber.state = 2;
        harness.events.push(`fiber-await-resolved:${entry.id}`);
      },
    };
    return fiber;
  };
  harness.loader = {
    entries() {
      return [...harness.entries.values()].map(({ options: entryOptions, fiber }) => ({
        options: entryOptions,
        fiber,
        disabled: false,
      }));
    },
    async create(entry) {
      const record = { id: entry.id, serverName: entry.config?.serverName, config: entry.config };
      harness.creates.push(record);
      harness.events.push(`create-start:${entry.id}`);
      if (typeof options.shouldGate === 'function' && options.shouldGate(entry, harness)) {
        const gate = deferred();
        harness.createGates.push({ id: entry.id, entry, release: gate.resolve, promise: gate.promise });
        await gate.promise;
      }
      const behavior = typeof options.createBehavior === 'function' ? options.createBehavior(entry, harness) : undefined;
      if (behavior?.reject !== undefined) {
        harness.events.push(`create-reject:${entry.id}`);
        throw behavior.reject;
      }
      if (behavior?.noEntry === true) {
        harness.events.push(`create-no-entry:${entry.id}`);
        return entry.id;
      }
      const fiber = makeFiber(entry);
      harness.fibers.set(entry.id, fiber);
      harness.entries.set(entry.id, { options: entry, fiber });
      harness.events.push(`create-end:${entry.id}`);
      return entry.id;
    },
    remove(id) {
      harness.removes.push(id);
      harness.events.push(`remove-call:${id}`);
      const record = harness.entries.get(id);
      if (record === undefined) {
        harness.events.push(`remove-missing:${id}`);
        throw new Error(`cannot resolve entry ${id}`);
      }
      record.fiber.detached = true;
      harness.entries.delete(id);
      harness.events.push(`remove-done:${id}`);
      return undefined;
    },
  };
  return harness;
}

function createHost(harness, plugin = apply) {
  const tools = new Map();
  const effects = [];
  const ctx = {
    logger: {
      warn(message) { harness.warnings.push(String(message)); },
      error(message) { harness.errors.push(String(message)); },
      info() {},
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => { if (tools.get(definition.name) === definition) tools.delete(definition.name); };
      },
      getAll() { return []; },
      restrict() { return () => {}; },
    },
    skills: {
      registerProvider() { return () => {}; },
      async list() { return []; },
      async get() { return undefined; },
    },
    agents: { list() { return []; } },
    loader: harness.loader,
    on() { return () => {}; },
    effect(callback, label) { effects.push({ callback, label }); return () => {}; },
    get(key) {
      if (key === 'connectors') return harness.connectors;
      return undefined;
    },
    plugin() { throw new Error('ctx.plugin is not used by this fixture'); },
  };
  plugin(ctx, {});
  const cleanup = effects.find((effect) => effect.label === 'mcp-skill-manager: agent-layer cleanup');
  let disposed = false;
  return {
    ctx,
    tools,
    async dispose() {
      if (disposed) return;
      disposed = true;
      if (cleanup !== undefined) await cleanup.callback()();
    },
    call(name, args = {}) {
      const tool = tools.get(name);
      assert.ok(tool, `tool ${name} is registered`);
      return tool.execute(args);
    },
  };
}

async function listServers(host) {
  return (await host.call('manager_mcp_list')).servers;
}

function withTempHome(name) {
  const home = mkdtemp(join(tmpdir(), `msm-gen-${name}-`));
  return home;
}

test('generation race: old remove/disable wait for pending teardown across dispose and cannot overwrite new C', async () => {
  for (const action of ['remove', 'disable']) {
    const home = await withTempHome(`stale-${action}`);
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    let harness;
    let host1;
    let host2;
    let restarted;
    try {
      await writeInitialState(home, [serverEntry('A', true)]);
      harness = makeHarness({
        asyncTeardown(entry, h) {
          return entry.config?.serverName === 'A' && h.creates.filter((item) => item.serverName === 'A').length === 1;
        },
      });
      host1 = createHost(harness);
      await waitFor(async () => (await listServers(host1)).some((server) => server.serverName === 'A' && server.live), 'old A live');
      const oldEntryId = [...harness.entries.keys()][0];
      const oldOp = background(() => host1.call(
        action === 'remove' ? 'manager_mcp_remove' : 'manager_mcp_toggle',
        action === 'remove' ? { serverName: 'A' } : { serverName: 'A', enabled: false },
      ));
      await waitFor(() => harness.events.includes(`fiber-await-pending:${oldEntryId}`), 'old A teardown gate');
      assert.equal(oldOp.status, 'pending', 'old request waits for the pending teardown while active');

      await withTimeout(host1.dispose(), 'old generation dispose');
      assert.notEqual(oldOp.status, 'fulfilled', 'dispose cancels the old waiting request instead of reporting success');
      assert.equal(oldOp.status, 'pending', 'dispose shares the in-flight removal instead of settling it');

      host2 = createHost(harness);
      await waitFor(async () => (await listServers(host2)).some((server) => server.serverName === 'A' && server.live), 'new A live');
      const newEntryId = [...harness.entries.keys()].find((id) => id !== oldEntryId);
      assert.ok(newEntryId !== undefined, 'each generation attempt gets a distinct loader id');
      await host2.call('manager_mcp_add', { serverName: 'C', transport: 'stdio', command: 'cmd-C' });
      await waitFor(async () => (await listServers(host2)).some((server) => server.serverName === 'C' && server.live), 'new C live');
      assert.deepEqual(mcpSummary(await readDisk(home)), [['A', true], ['C', true]]);

      harness.teardownGates[0].release();
      await waitFor(() => oldOp.status !== 'pending', 'old request settles');
      await settleTurns();
      assert.equal(oldOp.status, 'rejected', 'old request must not report success');
      assert.equal(oldOp.error?.code, 'stale-generation');
      assert.deepEqual(mcpSummary(await readDisk(home)), [['A', true], ['C', true]], 'new C survives old completion');
      const servers = await listServers(host2);
      assert.deepEqual(servers.map((server) => [server.serverName, server.live]).sort(), [['A', true], ['C', true]]);
      assert.equal(harness.removes.filter((id) => id === oldEntryId).length, 1, 'the old entry is removed exactly once');
      assert.equal(harness.entries.has(oldEntryId), false, 'old entry is detached');
      assert.equal(harness.entries.has(newEntryId), true, 'new entry is untouched');

      await host2.dispose();
      assert.equal(harness.entries.size, 0);
      harness = makeHarness();
      restarted = createHost(harness);
      await waitFor(async () => (await listServers(restarted)).filter((server) => server.live).length === 2, 'restart mounts A and C');
      assert.deepEqual(mcpSummary(await readDisk(home)), [['A', true], ['C', true]]);
    } finally {
      if (host1) await host1.dispose().catch(() => {});
      if (host2) await host2.dispose().catch(() => {});
      if (restarted) await restarted.dispose().catch(() => {});
      for (const gate of harness?.teardownGates ?? []) gate.release();
      for (const gate of harness?.createGates ?? []) gate.release();
      await settleTurns();
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  }
});

test('generation race: fresh module evaluation keeps unique ids and old cleanup never deletes the new entry', async () => {
  const home = await withTempHome('reimport');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let harness;
  let oldHost;
  let newHost;
  try {
    await writeInitialState(home, [serverEntry('A', true)]);
    harness = makeHarness({
      shouldGate(entry, h) {
        return entry.config?.serverName === 'A' && h.creates.filter((item) => item.serverName === 'A').length === 1;
      },
    });
    oldHost = createHost(harness);
    await waitFor(() => harness.createGates.length === 1, 'old create gate');
    const oldGate = harness.createGates[0];
    await oldHost.dispose();

    const fresh = await import(`${HOST_URL.href}?generation=reimport`);
    newHost = createHost(harness, fresh.apply);
    await waitFor(async () => (await listServers(newHost)).some((server) => server.serverName === 'A' && server.live), 'new A live');
    const newEntry = harness.creates.find((item) => item.serverName === 'A' && item.id !== oldGate.id);
    assert.ok(newEntry, 'new generation created its own entry');
    assert.notEqual(newEntry.id, oldGate.id, 'ids stay unique across module evaluation');

    oldGate.release();
    await waitFor(() => harness.removes.includes(oldGate.id), 'old late cleanup');
    await settleTurns();
    assert.equal(harness.entries.has(oldGate.id), false);
    assert.equal(harness.entries.has(newEntry.id), true, 'old cleanup removes only its own entry');
    assert.ok((await listServers(newHost)).some((server) => server.serverName === 'A' && server.live));

    const saved = harness.entries.get(newEntry.id);
    harness.entries.delete(newEntry.id);
    let listed = await listServers(newHost);
    assert.equal(listed.find((server) => server.serverName === 'A').live, false, 'live reflects the real loader entry, not only state');
    harness.entries.set(newEntry.id, saved);
    listed = await listServers(newHost);
    assert.equal(listed.find((server) => server.serverName === 'A').live, true);
  } finally {
    if (oldHost) await oldHost.dispose().catch(() => {});
    if (newHost) await newHost.dispose().catch(() => {});
    for (const gate of harness?.createGates ?? []) gate.release();
    await settleTurns();
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test('generation race: synchronous remove with async teardown overlaps dispose without blocking or overwriting', async () => {
  const home = await withTempHome('teardown');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let harness;
  let host1;
  let host2;
  let restarted;
  try {
    await writeInitialState(home, [serverEntry('A', true)]);
    harness = makeHarness({
      asyncTeardown(entry, h) {
        return entry.config?.serverName === 'A' && h.creates.filter((item) => item.serverName === 'A').length === 1;
      },
    });
    host1 = createHost(harness);
    await waitFor(async () => (await listServers(host1)).some((server) => server.serverName === 'A' && server.live), 'A live');
    const oldId = harness.entries.keys().next().value;
    const oldRemove = background(() => host1.call('manager_mcp_remove', { serverName: 'A' }));
    await waitFor(() => harness.events.includes(`fiber-await-pending:${oldId}`), 'old teardown pending');
    assert.equal(harness.entries.has(oldId), false, 'entry was synchronously detached before teardown settled');
    assert.equal(oldRemove.status, 'pending');

    await withTimeout(host1.dispose(), 'dispose while teardown pending');
    assert.equal(oldRemove.status, 'pending', 'dispose does not block on the in-flight teardown');
    assert.equal(harness.removes.filter((id) => id === oldId).length, 1, 'dispose shares the in-flight removal');

    host2 = createHost(harness);
    await waitFor(async () => (await listServers(host2)).some((server) => server.serverName === 'A' && server.live), 'new A live');
    await host2.call('manager_mcp_add', { serverName: 'C', transport: 'stdio', command: 'cmd-C' });
    await waitFor(async () => (await listServers(host2)).some((server) => server.serverName === 'C' && server.live), 'new C live');
    assert.deepEqual(mcpSummary(await readDisk(home)), [['A', true], ['C', true]]);

    harness.teardownGates[0].release();
    await waitFor(() => oldRemove.status !== 'pending', 'old remove settles');
    await settleTurns();
    assert.equal(oldRemove.status, 'rejected', 'old remove cannot report success after dispose');
    assert.equal(oldRemove.error?.code, 'stale-generation');
    assert.deepEqual(mcpSummary(await readDisk(home)), [['A', true], ['C', true]], 'new C is not overwritten');
    const newId = [...harness.entries.keys()].find((id) => id !== oldId && harness.entries.get(id).options.config?.serverName === 'A');
    assert.ok(newId !== undefined, 'new A entry survives');
    assert.equal(harness.entries.has(oldId), false);

    await host2.dispose();
    harness = makeHarness();
    restarted = createHost(harness);
    await waitFor(async () => (await listServers(restarted)).filter((server) => server.live).length === 2, 'restart A and C');
    assert.deepEqual(mcpSummary(await readDisk(home)), [['A', true], ['C', true]]);
  } finally {
    if (host1) await host1.dispose().catch(() => {});
    if (host2) await host2.dispose().catch(() => {});
    if (restarted) await restarted.dispose().catch(() => {});
    for (const gate of harness?.teardownGates ?? []) gate.release();
    for (const gate of harness?.createGates ?? []) gate.release();
    await settleTurns();
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test('generation race: mount import/apply failures are not live and failed entries are cleaned', async () => {
  for (const mode of ['create-reject', 'no-entry', 'fiber-reject']) {
    const home = await withTempHome(mode);
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    let harness;
    let host;
    try {
      await writeInitialState(home, [serverEntry('A', true)]);
      harness = makeHarness({
        createBehavior(entry) {
          if (entry.config?.serverName !== 'A') return undefined;
          if (mode === 'create-reject') return { reject: new Error('create refused') };
          if (mode === 'no-entry') return { noEntry: true };
          if (mode === 'fiber-reject') return undefined;
          return undefined;
        },
        fiberAwaitError(entry) {
          return mode === 'fiber-reject' && entry.config?.serverName === 'A' ? new Error('apply failed') : undefined;
        },
      });
      host = createHost(harness);
      await waitFor(() => harness.warnings.some((message) => message.includes('mount of "A" failed')), 'mount failure visible');
      await settleTurns();
      const listed = await listServers(host);
      assert.equal(listed.find((server) => server.serverName === 'A').live, false, `${mode}: failed mount is not live`);
      assert.equal(harness.entries.size, 0, `${mode}: no failed entry remains in the loader`);
      const added = await host.call('manager_groups_create', { name: 'StillWorks' });
      assert.ok(added.id, `${mode}: plugin writes remain available`);
      await host.dispose();
    } finally {
      if (host) await host.dispose().catch(() => {});
      for (const gate of harness?.createGates ?? []) gate.release();
      await settleTurns();
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  }
});

test('generation race: a hanging create does not block other servers, writes, or dispose, and is cleaned late', async () => {
  const home = await withTempHome('never-settle');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let harness;
  let host;
  let restarted;
  try {
    await writeInitialState(home, [serverEntry('A', true), serverEntry('B', true)]);
    harness = makeHarness({
      shouldGate(entry, h) {
        return entry.config?.serverName === 'A' && h.creates.filter((item) => item.serverName === 'A').length === 1;
      },
    });
    host = createHost(harness);
    await waitFor(() => harness.createGates.length === 1, 'A create gate');
    const oldAId = harness.createGates[0].id;
    await waitFor(async () => (await listServers(host)).some((server) => server.serverName === 'B' && server.live), 'B mounts while A create hangs');
    const created = await host.call('manager_groups_create', { name: 'Writable' });
    assert.ok(created.id, 'state writes are not blocked by the hanging create');
    const diskWhileHanging = JSON.parse(await readFile(join(home, 'mcp-skill-manager', 'state.json'), 'utf8'));
    assert.deepEqual(diskWhileHanging.groups.map((group) => group.name), ['Writable']);

    await withTimeout(host.dispose(), 'dispose with hanging create');
    assert.equal(harness.entries.has(oldAId), false, 'entry was never created before dispose');

    restarted = createHost(harness);
    await waitFor(async () => (await listServers(restarted)).filter((server) => server.live).length === 2, 'new generation mounts A and B');
    await restarted.call('manager_mcp_add', { serverName: 'C', transport: 'stdio', command: 'cmd-C' });
    await waitFor(async () => (await listServers(restarted)).some((server) => server.serverName === 'C' && server.live), 'C live');
    assert.deepEqual(mcpSummary(await readDisk(home)), [['A', true], ['B', true], ['C', true]]);

    harness.createGates[0].release();
    await waitFor(() => harness.entries.has(oldAId) === false && harness.removes.includes(oldAId), 'late old entry reclaimed');
    await settleTurns();
    const activeIds = [...harness.entries.values()].map((entry) => entry.options.config?.serverName).sort();
    assert.deepEqual(activeIds, ['A', 'B', 'C'], 'only the new generation entries stay mounted');
    assert.deepEqual(mcpSummary(await readDisk(home)), [['A', true], ['B', true], ['C', true]]);
  } finally {
    for (const gate of harness?.createGates ?? []) gate.release();
    if (host) await host.dispose().catch(() => {});
    if (restarted) await restarted.dispose().catch(() => {});
    await settleTurns();
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test('generation race: removing or replacing a server does not wait for a hanging create', async () => {
  const home = await withTempHome('cancel-hanging-create');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let harness;
  let host;
  try {
    await writeInitialState(home, [serverEntry('A', true)]);
    harness = makeHarness({
      shouldGate(entry, h) {
        return entry.config?.serverName === 'A' && h.creates.filter((item) => item.serverName === 'A').length === 1;
      },
    });
    host = createHost(harness);
    await waitFor(() => harness.createGates.length === 1, 'A hanging create gate');
    const firstId = harness.createGates[0].id;

    await withTimeout(host.call('manager_mcp_remove', { serverName: 'A' }), 'remove does not wait for hanging create');
    assert.deepEqual(mcpSummary(await readDisk(home)), [], 'removal is committed while the old create is still pending');

    await host.call('manager_mcp_add', { serverName: 'A', transport: 'stdio', command: 'cmd-A' });
    await waitFor(async () => (await listServers(host)).some((server) => server.serverName === 'A' && server.live), 're-added A mounts');
    const newId = [...harness.entries.keys()].find((id) => id !== firstId);
    assert.ok(newId !== undefined && newId !== firstId, 're-added server uses a fresh entry id');

    harness.createGates[0].release();
    await waitFor(() => harness.entries.has(firstId) === false && harness.removes.includes(firstId), 'late old A cleaned');
    await settleTurns();
    assert.equal(harness.entries.has(newId), true, 'old late cleanup must not remove the new A entry');
    assert.deepEqual(mcpSummary(await readDisk(home)), [['A', true]]);
    assert.equal((await listServers(host)).find((server) => server.serverName === 'A')?.live, true);
  } finally {
    for (const gate of harness?.createGates ?? []) gate.release();
    if (host) await host.dispose().catch(() => {});
    await settleTurns();
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test('generation race: old import waiting for connectors aborts before side effects after dispose', async () => {
  const home = await withTempHome('import-watch');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let harness;
  let host1;
  let host2;
  const listingGate = deferred();
  const saved = [];
  try {
    await writeInitialState(home, [serverEntry('A', true)]);
    const connectors = {
      async *watchServers() {
        await listingGate.promise;
        yield { available: true, revision: 'rev-1', servers: [] };
      },
      async saveServer(draft, revision) { saved.push({ draft, revision }); },
      async setServerEnabled() {},
      async removeServer() {},
    };
    harness = makeHarness({ connectors });
    host1 = createHost(harness);
    await waitFor(async () => (await listServers(host1)).some((server) => server.serverName === 'A' && server.live), 'A live');
    const oldImport = background(() => host1.call('manager_mcp_import_to_connector', { serverName: 'A' }));
    await settleTurns(3);
    assert.equal(oldImport.status, 'pending');
    await withTimeout(host1.dispose(), 'dispose during import listing');

    host2 = createHost(harness);
    await waitFor(async () => (await listServers(host2)).some((server) => server.serverName === 'A' && server.live), 'new A live');
    await host2.call('manager_mcp_add', { serverName: 'C', transport: 'stdio', command: 'cmd-C' });
    await waitFor(async () => (await listServers(host2)).some((server) => server.serverName === 'C' && server.live), 'new C live');
    listingGate.resolve();
    await waitFor(() => oldImport.status !== 'pending', 'old import settles');
    await settleTurns();
    assert.equal(oldImport.status, 'rejected');
    assert.equal(oldImport.error?.code, 'stale-generation');
    assert.equal(saved.length, 0, 'stale import never writes the official connector row');
    assert.deepEqual(mcpSummary(await readDisk(home)), [['A', true], ['C', true]]);
    assert.ok((await listServers(host2)).some((server) => server.serverName === 'A' && server.live), 'new A mount stays live');
  } finally {
    listingGate.resolve();
    if (host1) await host1.dispose().catch(() => {});
    if (host2) await host2.dispose().catch(() => {});
    for (const gate of harness?.createGates ?? []) gate.release();
    await settleTurns();
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test('generation race: old import blocked in saveServer rejects and rolls back only its own connector row', async () => {
  const home = await withTempHome('import-save');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let harness;
  let host1;
  let host2;
  const saveGate = deferred();
  const calls = { save: 0, remove: [] };
  let listIndex = 0;
  try {
    await writeInitialState(home, [serverEntry('A', true)]);
    const connectors = {
      async *watchServers() {
        listIndex += 1;
        if (listIndex === 1) yield { available: true, revision: 'rev-1', servers: [] };
        else if (listIndex === 2) {
          yield {
            available: true,
            revision: 'rev-2',
            servers: [{
              id: 'mcp-server-A',
              name: 'A',
              state: 'on',
              inherited: false,
              raw: { serverName: 'A', transport: 'stdio', command: 'cmd-A', args: [], env: {} },
            }],
          };
        } else yield { available: true, revision: 'rev-3', servers: [] };
      },
      async saveServer() {
        calls.save += 1;
        await saveGate.promise;
      },
      async setServerEnabled() {},
      async removeServer(id) { calls.remove.push(id); },
    };
    harness = makeHarness({ connectors });
    host1 = createHost(harness);
    await waitFor(async () => (await listServers(host1)).some((server) => server.serverName === 'A' && server.live), 'A live');
    const oldImport = background(() => host1.call('manager_mcp_import_to_connector', { serverName: 'A' }));
    await waitFor(() => calls.save === 1, 'old import reached saveServer');
    await withTimeout(host1.dispose(), 'dispose during saveServer');

    host2 = createHost(harness);
    await waitFor(async () => (await listServers(host2)).some((server) => server.serverName === 'A' && server.live), 'new A live');
    await host2.call('manager_mcp_add', { serverName: 'C', transport: 'stdio', command: 'cmd-C' });
    await waitFor(async () => (await listServers(host2)).some((server) => server.serverName === 'C' && server.live), 'new C live');
    saveGate.resolve();
    await waitFor(() => oldImport.status !== 'pending', 'old import settles');
    await settleTurns();
    assert.equal(oldImport.status, 'rejected');
    assert.equal(oldImport.error?.code, 'stale-generation');
    assert.deepEqual(calls.remove, ['mcp-server-A'], 'stale import removes the official row it just created');
    assert.deepEqual(mcpSummary(await readDisk(home)), [['A', true], ['C', true]]);
    assert.ok((await listServers(host2)).some((server) => server.serverName === 'A' && server.live));
  } finally {
    saveGate.resolve();
    if (host1) await host1.dispose().catch(() => {});
    if (host2) await host2.dispose().catch(() => {});
    for (const gate of harness?.createGates ?? []) gate.release();
    await settleTurns();
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});
