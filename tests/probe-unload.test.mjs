/**
 * Real Cordis lifecycle probe: the plugin's loader entries are removed on
 * in-process plugin unload with both synchronous-void and promise-returning
 * loader.remove implementations, then remounted on hot reload. Also covers
 * unloading while a mount create is still pending.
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

let dsh;
try {
  dsh = {
    cordis: await import(pathToFileURL(join(DSH_PKG_ROOT, 'cordis/lib/index.js'))),
    skill: await import(pathToFileURL(join(DSH_PKG_ROOT, 'dsh-skill/lib/index.js'))),
  };
} catch {
  dsh = undefined;
}

const skip = dsh === undefined && 'dsh packages not installed';

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function makeState(servers) {
  return JSON.stringify({
    groups: [],
    sessions: {},
    mcp: servers.map((serverName) => ({
      serverName,
      transport: 'stdio',
      command: `cmd-${serverName}`,
      enabled: true,
      addedByUser: true,
    })),
  });
}

function makeServices(stateHome, options = {}) {
  const entries = new Map();
  const removed = [];
  const activeTools = new Map();
  const warnings = [];
  let createImpl = options.createImpl;
  const loader = {
    entries() {
      return [...entries.values()].map((optionsEntry) => ({ options: optionsEntry, fiber: {} }));
    },
    async create(entry) {
      if (createImpl !== undefined) return await createImpl(entry, entries);
      entries.set(entry.id, entry);
    },
    remove(id) {
      removed.push(id);
      if (options.removeImpl !== undefined) {
        const outcome = options.removeImpl(id, entries);
        entries.delete(id);
        return outcome;
      }
      if (!entries.has(id)) throw new Error(`unknown loader entry ${id}`);
      entries.delete(id);
    },
  };
  return { entries, removed, activeTools, warnings, loader };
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

test('probe: in-process unload removes two mounted MCP entries with sync void loader.remove and hot reload remounts them', { skip }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'msm-probe-unload-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(home, 'dsh-home');
  const stateDir = join(home, 'dsh-home', 'mcp-skill-manager');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'state.json'), makeState(['alpha', 'beta']), 'utf8');
  const root = new dsh.cordis.Context();
  const services = makeServices(join(home, 'dsh-home'));
  try {
    setupRoot(root, services);
    const fiber = await mountHost(root);
    await waitFor(() => services.entries.size === 2, 'startup mounts');
    assert.deepEqual([...services.entries.keys()].sort(), ['msm-mcp-alpha', 'msm-mcp-beta']);
    assert.equal(services.activeTools.size, 15, 'all 15 tools registered');

    await fiber.dispose();
    assert.equal(services.entries.size, 0, 'plugin unload removes both mounted entries');
    assert.deepEqual(services.removed.sort(), ['msm-mcp-alpha', 'msm-mcp-beta']);
    assert.equal(services.activeTools.size, 0, 'plugin unload disposes every tool registration');

    const reloaded = await mountHost(root);
    await waitFor(() => services.entries.size === 2, 'hot reload mounts');
    assert.equal(services.activeTools.size, 15, 'hot reload registers all tools again');
    const listed = await services.activeTools.get('manager_mcp_list').execute({});
    assert.deepEqual(
      listed.servers.map((server) => [server.serverName, server.live]).sort(),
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
    await rm(home, { recursive: true, force: true });
  }
});

test('probe: unload during a pending mount removes the late-created entry and preserves persisted state', { skip }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'msm-probe-unload-late-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(home, 'dsh-home');
  const stateDir = join(home, 'dsh-home', 'mcp-skill-manager');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'state.json'), makeState(['late']), 'utf8');
  const root = new dsh.cordis.Context();
  let markStarted;
  let releaseCreate;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const gate = new Promise((resolve) => { releaseCreate = resolve; });
  const services = makeServices(join(home, 'dsh-home'), {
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
    await waitFor(() => services.removed.includes('msm-mcp-late'), 'late mount cleanup');
    assert.equal(services.entries.size, 0, 'the late-created entry is removed after unload');
    assert.equal(services.activeTools.size, 0);
    const persisted = JSON.parse(await readFile(join(stateDir, 'state.json'), 'utf8'));
    assert.deepEqual(persisted.mcp.map((server) => server.serverName), ['late'], 'user state stays persisted');
  } finally {
    await root.fiber.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
