/**
 * Real Cordis lifecycle probe: the plugin's loader entries are removed on
 * in-process plugin unload with sync-void, throwing, and promise-returning
 * loader.remove implementations, then remounted on hot reload. Also covers
 * unloading while a mount create is still pending and cross-generation
 * ownership when the next generation mounts the same serverName immediately.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { apply as applyHost, inject as hostInject, name as hostName } from '../lib/index.js';

const DSH_PKG_ROOT = process.env.DSH_PKG_ROOT ?? (existsSync('/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai') ? '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai' : '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');

const dsh = {
  cordis: await import(pathToFileURL(join(DSH_PKG_ROOT, 'cordis/lib/index.js'))),
  skill: await import(pathToFileURL(join(DSH_PKG_ROOT, 'dsh-skill/lib/index.js'))),
};

const normalizeEntryId = (value) => String(value).replace(/(msm-mcp-[A-Za-z0-9_-]+)-\d+/g, '$1');

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function makeState(servers) {
  return JSON.stringify({
    groups: [],
    sessions: {},
    mcp: servers.map((entry) => {
      const serverName = typeof entry === 'string' ? entry : entry.serverName;
      return {
        serverName,
        transport: 'stdio',
        command: `cmd-${serverName}`,
        enabled: typeof entry === 'string' ? true : entry.enabled,
        addedByUser: true,
      };
    }),
  });
}

function makeServices(options = {}) {
  const entries = new Map();
  const creates = [];
  const removed = [];
  const activeTools = new Map();
  const warnings = [];
  const loader = {
    entries() {
      return [...entries.values()].map((optionsEntry) => ({ options: optionsEntry, fiber: { await: async () => {} } }));
    },
    async create(entry) {
      creates.push(entry.id);
      if (options.createImpl !== undefined) return await options.createImpl(entry, entries);
      entries.set(entry.id, entry);
    },
    remove(id) {
      removed.push(id);
      if (options.removeImpl !== undefined) {
        const outcome = options.removeImpl(id, entries);
        if (outcome !== undefined && typeof outcome.then === 'function') {
          return outcome.then(() => { entries.delete(id); });
        }
        entries.delete(id);
        return outcome;
      }
      if (!entries.has(id)) throw new Error(`cannot resolve entry ${id}`);
      entries.delete(id);
    },
  };
  return { entries, creates, removed, activeTools, warnings, loader };
}

function setupRoot(root, services) {
  root.logger = { warn(message) { services.warnings.push(message); }, error() {}, info() {} };
  new dsh.skill.SkillRegistry(root);
  root.provide('tools', {
    register(definition) {
      services.activeTools.set(definition.name, definition);
      return () => { services.activeTools.delete(definition.name); };
    },
    getAll() { return []; },
    restrict() { return () => {}; },
  });
  root.provide('agents', { list: () => [] });
  root.provide('loader', services.loader);
}

async function mountHost(root) {
  const fiber = root.plugin({ name: hostName, inject: hostInject, apply: applyHost });
  await fiber;
  assert.equal(fiber.state, 2, 'plugin fiber activates');
  return fiber;
}

async function liveServers(services) {
  const tool = services.activeTools.get('manager_mcp_list');
  assert.ok(tool, 'manager_mcp_list is registered');
  return (await tool.execute({})).servers;
}

async function prepareState(servers) {
  const home = await mkdtemp(join(tmpdir(), 'msm-probe-unload-'));
  const stateDir = join(home, 'dsh-home', 'mcp-skill-manager');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'state.json'), makeState(servers), 'utf8');
  return { home, stateDir, restore: () => rm(home, { recursive: true, force: true }) };
}

test('probe: in-process unload removes two mounted MCP entries with sync void loader.remove and hot reload remounts them', async () => {
  const { home, restore } = await prepareState(['alpha', 'beta']);
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(home, 'dsh-home');
  const root = new dsh.cordis.Context();
  const services = makeServices();
  try {
    setupRoot(root, services);
    const fiber = await mountHost(root);
    await waitFor(() => services.entries.size === 2, 'startup mounts');
    assert.deepEqual([...services.entries.keys()].map(normalizeEntryId).sort(), ['msm-mcp-alpha', 'msm-mcp-beta']);
    assert.equal(services.activeTools.size, 15, 'all 15 tools registered');

    await fiber.dispose();
    assert.equal(services.entries.size, 0, 'plugin unload removes both mounted entries');
    assert.deepEqual(services.removed.map(normalizeEntryId).sort(), ['msm-mcp-alpha', 'msm-mcp-beta']);
    assert.equal(services.activeTools.size, 0, 'plugin unload disposes every tool registration');
    await fiber.dispose();
    assert.equal(services.removed.length, 2, 'host fiber disposal is idempotent');

    const reloaded = await mountHost(root);
    await waitFor(() => services.entries.size === 2, 'hot reload mounts');
    assert.equal(services.activeTools.size, 15, 'hot reload registers all tools again');
    const listed = await liveServers(services);
    assert.deepEqual(
      listed.map((server) => [server.serverName, server.live]).sort(),
      [['alpha', true], ['beta', true]],
      'hot reload restores both persisted user MCP mounts',
    );
    await reloaded.dispose();
    assert.equal(services.entries.size, 0);
    assert.equal(services.activeTools.size, 0);
  } finally {
    await root.fiber.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await restore();
  }
});

test('probe: unload during a pending mount removes the late-created entry and preserves persisted state', async () => {
  const { home, stateDir, restore } = await prepareState(['late']);
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(home, 'dsh-home');
  const root = new dsh.cordis.Context();
  let markStarted;
  let releaseCreate;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const gate = new Promise((resolve) => { releaseCreate = resolve; });
  const services = makeServices({
    async createImpl(entry, entries) {
      markStarted();
      await gate;
      entries.set(entry.id, entry);
    },
  });
  try {
    setupRoot(root, services);
    const fiber = await mountHost(root);
    await started;
    assert.equal(services.entries.size, 0, 'create has not settled yet');
    await fiber.dispose();
    releaseCreate();
    await waitFor(() => services.removed.length === 1, 'late mount cleanup');
    assert.equal(normalizeEntryId(services.removed[0]), 'msm-mcp-late');
    assert.equal(services.entries.size, 0, 'the late-created entry is removed after unload');
    assert.equal(services.activeTools.size, 0);
    const persisted = JSON.parse(await readFile(join(stateDir, 'state.json'), 'utf8'));
    assert.deepEqual(persisted.mcp.map((server) => server.serverName), ['late'], 'user state stays persisted');
  } finally {
    releaseCreate();
    await root.fiber.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await restore();
  }
});

for (const order of ['new-first', 'old-first']) {
  test(`probe: hot reload while old create is pending preserves the new generation (${order})`, async () => {
    const { home, restore } = await prepareState(['same']);
    const previousHome = process.env.DSH_HOME;
    process.env.DSH_HOME = join(home, 'dsh-home');
    const root = new dsh.cordis.Context();
    const pendingCreates = [];
    const services = makeServices({
      createImpl(entry, entries) {
        return new Promise((resolve) => {
          pendingCreates.push({
            id: entry.id,
            finish() {
              entries.set(entry.id, entry);
              resolve();
            },
          });
        });
      },
    });
    try {
      setupRoot(root, services);
      const oldFiber = await mountHost(root);
      await waitFor(() => pendingCreates.length === 1, 'old create start');
      const oldCreate = pendingCreates[0];
      await oldFiber.dispose();
      assert.equal(services.removed.length, 0, 'disposing before create settles does not remove another entry');

      const newFiber = await mountHost(root);
      await waitFor(() => pendingCreates.length === 2, 'new create start');
      const newCreate = pendingCreates[1];
      assert.notEqual(newCreate.id, oldCreate.id, 'the next generation uses a distinct loader entry id');

      if (order === 'new-first') {
        newCreate.finish();
        await waitFor(async () => (await liveServers(services)).some((server) => server.live), 'new generation mount');
        oldCreate.finish();
        await waitFor(() => services.removed.includes(oldCreate.id), 'old generation late cleanup');
        assert.equal(services.entries.has(oldCreate.id), false, 'the old entry is gone');
        assert.equal(services.entries.has(newCreate.id), true, 'the new entry survives old generation cleanup');
        assert.deepEqual(services.removed.map(normalizeEntryId), ['msm-mcp-same']);
      } else {
        oldCreate.finish();
        await waitFor(() => services.removed.includes(oldCreate.id), 'old generation late cleanup');
        assert.equal(services.entries.size, 0, 'the old entry is removed before the new create settles');
        newCreate.finish();
        await waitFor(async () => (await liveServers(services)).some((server) => server.live), 'new generation mount');
        assert.equal(services.entries.has(newCreate.id), true, 'the later new entry stays mounted');
        assert.equal(services.entries.has(oldCreate.id), false);
      }
      const listed = await liveServers(services);
      assert.deepEqual(listed.map((server) => [server.serverName, server.live]), [['same', true]], 'the new generation is usable');
      assert.equal(services.warnings.length, 0, 'cross-generation cleanup stays clean');

      await newFiber.dispose();
      assert.equal(services.entries.size, 0, 'disposing the new generation leaves no entry');
      assert.equal(services.removed.at(-1), newCreate.id, 'the new generation removes only its own entry');
    } finally {
      for (const pending of pendingCreates) pending.finish();
      await root.fiber.dispose();
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      await restore();
    }
  });
}

for (const failure of ['throw', 'reject']) {
  test(`probe: unload continues past a ${failure === 'throw' ? 'synchronous throw' : 'rejection'} and reports the failed entry`, async () => {
    const { home, restore } = await prepareState(['alpha', 'beta']);
    const previousHome = process.env.DSH_HOME;
    process.env.DSH_HOME = join(home, 'dsh-home');
    const root = new dsh.cordis.Context();
    const services = makeServices({
      removeImpl(id) {
        if (normalizeEntryId(id) === 'msm-mcp-alpha') {
          if (failure === 'throw') throw new Error('loader busy');
          return Promise.reject(new Error('loader rejected'));
        }
        return undefined;
      },
    });
    try {
      setupRoot(root, services);
      const fiber = await mountHost(root);
      await waitFor(() => services.entries.size === 2, 'startup mounts');
      const alphaId = [...services.entries.keys()].find((id) => normalizeEntryId(id) === 'msm-mcp-alpha');
      assert.ok(alphaId);
      await fiber.dispose();
      assert.deepEqual(services.removed.map(normalizeEntryId), ['msm-mcp-alpha', 'msm-mcp-beta'], 'both removals are attempted');
      assert.equal(services.entries.has(alphaId), true, 'the failed live entry remains visible in the loader');
      assert.equal(services.entries.size, 1);
      assert.ok(
        services.warnings.some((message) => String(message).includes('unload of "alpha" failed') && String(message).includes(alphaId)),
        'the one-shot disposer reports the failed entry id',
      );
      await fiber.dispose();
      assert.equal(services.removed.length, 2, 'the host fiber disposer is not re-run as a fake retry');
    } finally {
      await root.fiber.dispose();
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      await restore();
    }
  });
}
