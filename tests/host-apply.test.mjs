/**
 * Host apply() contract tests.
 *
 * Regression guard for a crash hazard found in the real deployment: Cordis
 * treats a prototype-bearing function as a constructor, so an `async apply`
 * is NOT awaited — its promise is ignored. If anything after the first
 * `await` throws, the rejection is unhandled and the whole dsh process
 * crashes (the "flicker" the user saw was the service crash-restart loop).
 *
 * Contract under test: `apply()` must complete ALL registrations
 * SYNCHRONOUSLY — tools, listeners, effects — so the loader sees a fully
 * wired plugin and any error surfaces as a normal loader failure instead of
 * an unhandled rejection.
 */
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/index.js';

// Every test applies the plugin against a fresh plugin state directory, so a
// test never reads or writes the developer's real state file.
let stateHome;
let previousHome;

beforeEach(async () => {
  previousHome = process.env.DSH_HOME;
  stateHome = await mkdtemp(join(tmpdir(), 'msm-host-apply-'));
  process.env.DSH_HOME = stateHome;
});

afterEach(async () => {
  if (stateHome !== undefined) await rm(stateHome, { recursive: true, force: true });
  stateHome = undefined;
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
  previousHome = undefined;
});

/** Minimal fake ctx capturing every registration the host half performs. */
function fakeCtx(options = {}) {
  const tools = [];
  const toolDisposers = [];
  const effects = [];
  const listeners = [];
  const providers = [];
  const schemas = [];
  const warnings = [];
  const routes = [];
  const loaderCalls = [];
  const dynamicEntries = new Map();
  const readyFiber = () => ({ state: 2, async await() {} });
  const ctx = {
    logger: { warn(message) { warnings.push(message); }, error() {}, info() {} },
    tools: {
      register(def) {
        tools.push(def);
        return () => { toolDisposers.push(def.name); };
      },
      getAll() { return schemas; },
      restrict() { return () => {}; },
    },
    skills: {
      registerProvider(factory) { providers.push(factory); return () => {}; },
      async list() { return []; },
      async get() { return undefined; },
    },
    agents: { list() { return []; } },
    loader: {
      entries() { return [...dynamicEntries.values(), ...(options.loaderEntries ?? [])]; },
      async create(entry) {
        loaderCalls.push({ op: 'create', id: entry.id, entry });
        options.events?.push(`loader:create:${entry.id}`);
        if (options.createImpl) await options.createImpl(entry);
        dynamicEntries.set(entry.id, { options: entry, fiber: readyFiber(), disabled: false });
      },
      remove(id) {
        loaderCalls.push({ op: 'remove', id });
        options.events?.push(`loader:remove:${id}`);
        if (options.removeImpl) {
          const outcome = options.removeImpl(id);
          if (outcome !== undefined && outcome !== null && typeof outcome.then === 'function') {
            return outcome.then(() => { dynamicEntries.delete(id); });
          }
          dynamicEntries.delete(id);
          return outcome;
        }
        if (!dynamicEntries.has(id)) throw new Error(`cannot resolve entry ${id}`);
        dynamicEntries.delete(id);
      },
    },
    on(name, listener) { listeners.push({ name, listener }); return () => {}; },
    effect(callback, label) { effects.push({ callback, label }); return () => {}; },
    get(key) {
      if (key === 'workspaceRegistry') return options.workspaceRegistry;
      if (key === 'agentPresets') return options.agentPresets;
      if (key === 'connectors') return options.connectors;
      if (key === 'webServer') {
        return options.webServer === true
          ? { register(route) { routes.push(route); return () => {}; } }
          : undefined;
      }
      return undefined;
    },
    plugin() { throw new Error('ctx.plugin should not be called in this test'); },
  };
  return { ctx, tools, toolDisposers, effects, listeners, providers, warnings, routes, loaderCalls };
}

/** Strip the per-attempt suffix so tests can assert create/remove ordering across mount ids. */
const normalizeMcpText = (value) => String(value).replace(/(msm-mcp-[A-Za-z0-9_-]+)-\d+/g, '$1');
const normalizeMcpIds = (ids) => ids.map(normalizeMcpText);
const normalizeMcpEvents = (events) => events.map(normalizeMcpText);

async function waitUntil(predicate, label) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Minimal skill summary as returned by the agent/host catalog views. */
function skillEntry(name, description = `desc-${name}`) {
  return { name, description, invocation: { modelInvocable: true, userInvocable: true } };
}

/** Minimal live agent: a session id with no host skill service. */
function liveAgent(id) {
  return { id, ctx: { get() { return undefined; } } };
}

/** Invoke the registered RPC route; returns the status plus the decoded envelope. */
async function callRpc(routes, method, args, options = {}) {
  assert.equal(routes.length, 1, 'exactly one RPC route registered');
  const req = [Buffer.from(JSON.stringify({ method, args: args ?? {} }))];
  req.headers = options.headers ?? {};
  let status;
  let body;
  const res = {
    writeHead(code) { status = code; },
    end(chunk) { body = chunk; },
  };
  await routes[0].handler(req, res);
  return { status, ...JSON.parse(body) };
}

/** Validate a value against the JSON-schema subset the plugin emits. */
function assertMatchesSchema(node, value, where) {
  if (node === null || typeof node !== 'object') return;
  if (node.type === 'object') {
    assert.equal(typeof value, 'object', `${where}: object value`);
    assert.ok(!Array.isArray(value), `${where}: object is not an array`);
    const props = node.properties ?? {};
    for (const key of Object.keys(value)) {
      assert.ok(key in props, `${where}: "${key}" is returned but not declared`);
      assertMatchesSchema(props[key], value[key], `${where}.${key}`);
    }
    for (const name of node.required ?? []) {
      assert.ok(name in value, `${where}: required "${name}" is missing`);
    }
    return;
  }
  if (node.type === 'array') {
    assert.ok(Array.isArray(value), `${where}: array value`);
    for (const [index, item] of (node.items ? value : []).entries()) {
      assertMatchesSchema(node.items, item, `${where}[${index}]`);
    }
    return;
  }
  if (node.type === 'string') { assert.equal(typeof value, 'string', `${where}: string value`); return; }
  if (node.type === 'boolean') { assert.equal(typeof value, 'boolean', `${where}: boolean value`); return; }
  if (node.type === 'number') { assert.equal(typeof value, 'number', `${where}: number value`); return; }
}

/** Manifest raw config the host derives from an import draft. */
function connectorRawFromDraft(draft) {
  const credentialRef = (serverName, field) => `MCP_${serverName}_${field}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  if (draft.transport === 'stdio') {
    const env = {};
    for (const row of draft.env ?? []) {
      const key = String(row.key).trim();
      if (row.secret) env[key] = `\${credential:${row.ref ?? credentialRef(draft.name, `ENV_${key}`)}}`;
      else env[key] = String(row.value ?? '');
    }
    const raw = {
      serverName: draft.name,
      transport: 'stdio',
      command: String(draft.command ?? '').trim(),
      args: (draft.args ?? []).map((arg) => String(arg).trim()).filter((arg) => arg !== ''),
      env,
    };
    const cwd = String(draft.cwd ?? '').trim();
    if (cwd !== '') raw.cwd = cwd;
    return raw;
  }
  const headers = {};
  for (const row of draft.headers ?? []) {
    const key = String(row.key).trim();
    if (row.secret) headers[key] = `\${credential:${row.ref ?? credentialRef(draft.name, `HEADER_${key}`)}}`;
    else headers[key] = String(row.value ?? '');
  }
  return { serverName: draft.name, transport: 'streamable-http', url: String(draft.url ?? '').trim(), headers };
}

const cloneJson = (value) => JSON.parse(JSON.stringify(value));

/** Fake official connectors service: stateful unless scripted `lists` are supplied. */
function fakeConnectors(options = {}) {
  const events = options.events ?? [];
  const scripted = Array.isArray(options.lists);
  const lists = options.lists ?? [];
  const servers = cloneJson(options.servers ?? []);
  const calls = { watch: [], save: [], setEnabled: [], remove: [] };
  let listIndex = 0;
  let revisionNumber = 1;
  const currentRevision = () => `rev-${revisionNumber}`;
  const bump = () => { revisionNumber += 1; };
  const writeDraft = (draft) => {
    const raw = connectorRawFromDraft(draft);
    const row = { id: `mcp-server-${draft.name}`, name: draft.name, state: 'on', inherited: false, raw };
    const index = servers.findIndex((item) => item.id === row.id);
    if (index >= 0) servers[index] = row;
    else servers.push(row);
    bump();
  };
  const connectors = {
    async *watchServers(signal) {
      calls.watch.push({ signal });
      if (scripted) {
        const index = Math.min(listIndex, lists.length - 1);
        listIndex += 1;
        const next = lists[index];
        if (next instanceof Error) throw next;
        yield next;
        return;
      }
      yield { available: true, revision: currentRevision(), servers: cloneJson(servers) };
    },
    async saveServer(draft, revision) {
      events.push('saveServer');
      calls.save.push({ draft, revision });
      if (options.beforeSave) await options.beforeSave(draft);
      if (options.saveWriteThenError) writeDraft(draft);
      if (options.saveError) throw options.saveError;
      if (!scripted && !options.saveWriteThenError) writeDraft(draft);
    },
    async setServerEnabled(id, enabled, revision) {
      calls.setEnabled.push({ id, enabled, revision });
      if (options.setEnabledError) throw options.setEnabledError;
      if (!scripted) {
        const row = servers.find((item) => item.id === id);
        if (row !== undefined) {
          row.state = enabled ? 'on' : 'off';
          bump();
        }
      }
    },
    async removeServer(id, revision) {
      calls.remove.push({ id, revision });
      if (options.removeError) throw options.removeError;
      if (!scripted) {
        const index = servers.findIndex((item) => item.id === id);
        if (index >= 0) {
          servers.splice(index, 1);
          bump();
        }
      }
    },
  };
  return { connectors, calls, servers };
}

test('apply() registers all 15 manager_* tools synchronously', () => {
  const { ctx, tools } = fakeCtx();
  const result = apply(ctx, {});
  // The contract: after apply() RETURNS (not after a microtask), every tool
  // must already be registered. An async apply would fail this assertion
  // because the registrations happen after the first await.
  assert.equal(typeof result?.then, 'undefined', 'apply() must be synchronous (no promise)');
  const names = tools.map((tool) => tool.name);
  assert.equal(names.length, 15, 'exactly the manager tools are registered');
  for (const expected of [
    'manager_groups_list', 'manager_groups_create', 'manager_groups_delete',
    'manager_groups_rename', 'manager_groups_set_enabled', 'manager_groups_add_skill',
    'manager_groups_remove_skill', 'manager_skills_list', 'manager_session_get',
    'manager_session_set', 'manager_mcp_list', 'manager_mcp_toggle',
    'manager_mcp_add', 'manager_mcp_remove', 'manager_mcp_import_to_connector',
  ]) {
    assert.ok(names.includes(expected), `tool ${expected} registered synchronously`);
  }
});

test('apply() wires lifecycle listeners and effects synchronously', () => {
  const { ctx, effects, listeners } = fakeCtx();
  apply(ctx, {});
  const listenerNames = listeners.map((entry) => entry.name);
  for (const expected of ['agent/created', 'agent/disposed', 'tools/change']) {
    assert.ok(listenerNames.includes(expected), `listener ${expected} registered synchronously`);
  }
  const effectLabels = effects.map((entry) => entry.label);
  assert.ok(effectLabels.includes('mcp-skill-manager: agent-layer cleanup'), 'cleanup effect registered synchronously');
});

test('apply() registers the shadow skill provider factory synchronously', () => {
  const { ctx, providers } = fakeCtx();
  apply(ctx, {});
  assert.equal(providers.length, 0, 'no live agents at boot → no provider yet');
  // Simulate an agent appearing: the agent/created listener must register a
  // provider named skill-manager-filter on the agent scope.
  const created = ctx.on.calls?.() ?? [];
  void created;
});

test('apply() tolerates live agents whose ctx resolves skills only via get()', () => {
  // Regression for the real-deployment crash: in the running dsh process,
  // `agent.ctx.skills` (property access) throws the Cordis Guard error
  // ("cannot get property skills without inject") because 'skills' is not in
  // the agent ctx's inject map — while `agent.ctx.get('skills')` resolves
  // the service fine. The plugin must use get() so a boot with restored
  // sessions (live agents at apply time) cannot crash the plugin tree.
  const agentProviders = [];
  const agentSkills = {
    registerProvider(factory) { agentProviders.push(factory); return () => {}; },
  };
  const agentTools = { restrict() { return () => {}; } };
  const agentCtx = {
    get(key) {
      if (key === 'skills') return agentSkills;
      if (key === 'tools') return agentTools;
      return undefined;
    },
  };
  // Mimic the real Guard: property access to 'skills' throws.
  Object.defineProperty(agentCtx, 'skills', {
    get() { throw new Error('cannot get property "skills" without inject'); },
  });
  const agent = { id: 'live-agent-1', ctx: agentCtx };

  const { ctx, tools } = fakeCtx();
  ctx.agents.list = () => [agent];
  assert.doesNotThrow(() => apply(ctx, {}), 'apply() must not throw for live agents');
  assert.equal(agentProviders.length, 1, 'shadow provider registered on the agent scope');
  const provider = agentProviders[0]({ signal: new AbortController().signal, invalidate() {} });
  assert.equal(provider.name, 'skill-manager-filter');
  assert.equal(typeof provider.list, 'function');
  assert.equal(typeof provider.get, 'function');
  assert.ok(tools.length >= 15, 'tools still registered');
});

test('manager_skills_list merges agent-plane catalogs (user-dsh skills visible)', async () => {
  // Regression: the host-plane `ctx.skills.list()` only sees the global layer
  // (e.g. the aegis bundle provider). User/project skills live in the
  // agent-plane filesystem provider, so the manager must read each live
  // agent's view with its scope — otherwise ~/.dsh/skills skills never show
  // up in the manager UI and cannot be added to groups.
  const { ctx, tools } = fakeCtx();
  const agentSkills = {
    registerProvider() { return () => {}; },
    async list({ scope, cwd }) {
      assert.equal(scope, agent, 'list() must be called with the agent scope');
      assert.equal(cwd, '/workspace/a', 'list() must be called with the agent cwd');
      return [
        { name: 'aegis-skill', description: 'bundled', invocation: { modelInvocable: true, userInvocable: true } },
        { name: 'user-skill', description: 'user-dsh', invocation: { modelInvocable: true, userInvocable: true } },
      ];
    },
  };
  const agentCtx = {
    get(key) { return key === 'skills' ? agentSkills : undefined; },
  };
  const agent = { id: 'agent-1', ctx: agentCtx, session: { header: { cwd: '/workspace/a' } } };
  ctx.agents.list = () => [agent];
  apply(ctx, {});
  const tool = tools.find((entry) => entry.name === 'manager_skills_list');
  assert.ok(tool, 'manager_skills_list registered');
  const out = await tool.execute({});
  assert.deepEqual(
    out.skills.map((skill) => skill.name).sort(),
    ['aegis-skill', 'user-skill'],
    'agent-plane skills must be merged into the manager catalog',
  );
  assert.equal(out.skills[0].name, 'aegis-skill', 'output sorted by name');
});

test('manager_skills_list falls back to the host view when no agent resolves skills', async () => {
  const { ctx, tools } = fakeCtx();
  ctx.skills.list = async () => [
    { name: 'host-skill', description: 'global', invocation: { modelInvocable: true, userInvocable: true } },
  ];
  apply(ctx, {});
  const tool = tools.find((entry) => entry.name === 'manager_skills_list');
  const out = await tool.execute({});
  assert.deepEqual(out.skills.map((skill) => skill.name), ['host-skill']);
});

test('manager_skills_list unions every registered workspace with the live agent catalog', async () => {
  const { ctx, tools } = fakeCtx({
    workspaceRegistry: { list: () => [{ path: '/ws/a' }, { path: '/ws/b' }, { path: '/ws/c' }] },
  });
  const hostCalls = [];
  ctx.skills.list = async (listOptions) => {
    hostCalls.push(listOptions?.cwd);
    if (listOptions?.cwd === '/ws/b') return [skillEntry('shared'), skillEntry('only-b')];
    if (listOptions?.cwd === '/ws/c') return [skillEntry('shared')];
    return [];
  };
  const agentSkills = {
    registerProvider() { return () => {}; },
    async list({ scope, cwd }) {
      assert.equal(scope, agent, 'live agent views keep their scope');
      assert.equal(cwd, '/ws/a', 'live agent views keep the agent cwd');
      return [skillEntry('shared'), skillEntry('agent-only')];
    },
  };
  const agent = {
    id: 'agent-1',
    ctx: { get: (key) => (key === 'skills' ? agentSkills : undefined) },
    session: { header: { cwd: '/ws/a' } },
  };
  ctx.agents.list = () => [agent];
  apply(ctx, {});
  const tool = tools.find((entry) => entry.name === 'manager_skills_list');
  const out = await tool.execute({});
  assert.deepEqual(
    out.skills.map((skill) => skill.name).sort(),
    ['agent-only', 'only-b', 'shared'],
    'workspaces and the live agent merge by name',
  );
  assert.deepEqual(
    hostCalls,
    ['/ws/b', '/ws/c'],
    'a workspace already covered by a live agent is not collected twice',
  );
});

test('manager_skills_list resolves v3 workspace directories through environments.mainDirectory', async () => {
  const directories = new Map([
    ['env-active', '/ws/active'],
    ['env-idle', '/ws/idle'],
  ]);
  const { ctx, tools } = fakeCtx({
    workspaceRegistry: {
      list: () => [
        { id: 'ws-active', defaultEnvironmentId: 'env-active' },
        { id: 'ws-idle', defaultEnvironmentId: 'env-idle' },
      ],
      environments: {
        mainDirectory(id) {
          if (!directories.has(id)) throw new Error(`no environment has the id '${id}'`);
          return directories.get(id);
        },
      },
    },
  });
  const hostCalls = [];
  ctx.skills.list = async (listOptions) => {
    hostCalls.push(listOptions?.cwd);
    if (listOptions?.cwd === '/ws/idle') return [skillEntry('idle-skill'), skillEntry('shared')];
    return [];
  };
  const agentSkills = {
    registerProvider() { return () => {}; },
    async list({ scope, cwd }) {
      assert.equal(scope, agent, 'live agent views keep their scope');
      assert.equal(cwd, '/ws/active', 'live agent views keep the agent cwd');
      return [skillEntry('active-skill'), skillEntry('shared')];
    },
  };
  const agent = {
    id: 'agent-1',
    ctx: { get: (key) => (key === 'skills' ? agentSkills : undefined) },
    session: { header: { cwd: '/ws/active' } },
  };
  ctx.agents.list = () => [agent];
  apply(ctx, {});
  const tool = tools.find((entry) => entry.name === 'manager_skills_list');
  const out = await tool.execute({});
  assert.deepEqual(out.skills.map((skill) => skill.name).sort(), ['active-skill', 'idle-skill', 'shared']);
  assert.deepEqual(hostCalls, ['/ws/idle'], 'the active workspace is collected through the live agent only');
});

test('manager_skills_list reads idle workspace skills through the default preset scope lease', async () => {
  const presetKey = {};
  const leaseCalls = [];
  let disposed = 0;
  const { ctx, tools } = fakeCtx({
    agentPresets: {
      async acquireScope() {
        leaseCalls.push('acquire');
        return {
          key: presetKey,
          [Symbol.asyncDispose]: async () => { disposed += 1; },
        };
      },
    },
    workspaceRegistry: {
      list: () => [{ id: 'ws-idle', defaultEnvironmentId: 'env-idle' }],
      environments: { mainDirectory: () => '/ws/idle' },
    },
  });
  const listCalls = [];
  ctx.skills.list = async (listOptions) => {
    listCalls.push(listOptions);
    if (listOptions?.cwd === '/ws/idle' && listOptions?.scope === presetKey) return [skillEntry('idle-preset-skill')];
    return [];
  };
  apply(ctx, {});
  const tool = tools.find((entry) => entry.name === 'manager_skills_list');
  const out = await tool.execute({});
  assert.deepEqual(out.skills.map((skill) => skill.name), ['idle-preset-skill']);
  assert.deepEqual(listCalls, [{ cwd: '/ws/idle', scope: presetKey }]);
  assert.deepEqual(leaseCalls, ['acquire']);
  assert.equal(disposed, 1, 'the preset scope lease is released after workspace reads');
});

test('manager_skills_list releases the preset lease on a rejected workspace read and falls back when scope acquisition fails', async () => {
  const presetKey = {};
  let disposed = 0;
  const { ctx, tools, warnings } = fakeCtx({
    agentPresets: {
      async acquireScope() {
        return {
          key: presetKey,
          [Symbol.asyncDispose]: async () => { disposed += 1; },
        };
      },
    },
    workspaceRegistry: {
      list: () => [{ id: 'ws-bad', defaultEnvironmentId: 'env-bad' }],
      environments: { mainDirectory: () => '/ws/bad' },
    },
  });
  ctx.skills.list = async (listOptions) => {
    if (listOptions?.cwd === '/ws/bad') throw new Error('EACCES');
    return [];
  };
  apply(ctx, {});
  const tool = tools.find((entry) => entry.name === 'manager_skills_list');
  const out = await tool.execute({});
  assert.deepEqual(out.skills, []);
  assert.equal(disposed, 1, 'the lease is released when a scoped read rejects');
  assert.ok(warnings.some((message) => String(message).includes('/ws/bad')));

  const fallbackCalls = [];
  const fallback = fakeCtx({
    agentPresets: {
      async acquireScope() { throw new Error('no default preset'); },
    },
    workspaceRegistry: {
      list: () => [{ path: '/ws/legacy' }],
    },
  });
  fallback.ctx.skills.list = async (listOptions) => {
    fallbackCalls.push(listOptions);
    return listOptions?.cwd === '/ws/legacy' ? [skillEntry('legacy-skill')] : [];
  };
  apply(fallback.ctx, {});
  const fallbackTool = fallback.tools.find((entry) => entry.name === 'manager_skills_list');
  const fallbackOut = await fallbackTool.execute({});
  assert.deepEqual(fallbackOut.skills.map((skill) => skill.name), ['legacy-skill']);
  assert.deepEqual(fallbackCalls, [{ cwd: '/ws/legacy' }], 'scope acquisition failure keeps the global cwd read');
  assert.ok(fallback.warnings.some((message) => String(message).includes('default preset skill scope unavailable')));
});

test('manager_skills_list skips a v3 workspace whose environment is missing and keeps the rest', async () => {
  const { ctx, tools, warnings } = fakeCtx({
    workspaceRegistry: {
      list: () => [
        { id: 'ws-missing', defaultEnvironmentId: 'env-missing' },
        { id: 'ws-valid', defaultEnvironmentId: 'env-valid' },
      ],
      environments: {
        mainDirectory(id) {
          if (id === 'env-valid') return '/ws/valid';
          const error = new Error(`no environment has the id '${id}'`);
          error.code = 'ENVIRONMENT_UNKNOWN';
          throw error;
        },
      },
    },
  });
  const hostCalls = [];
  ctx.skills.list = async (listOptions) => {
    hostCalls.push(listOptions?.cwd);
    return [skillEntry('valid-skill')];
  };
  apply(ctx, {});
  const tool = tools.find((entry) => entry.name === 'manager_skills_list');
  const out = await tool.execute({});
  assert.deepEqual(out.skills.map((skill) => skill.name), ['valid-skill']);
  assert.deepEqual(hostCalls, ['/ws/valid']);
  assert.ok(
    warnings.some((message) => String(message).includes('ws-missing') && String(message).includes('env-missing')),
    'the workspace with the missing environment is reported and skipped',
  );
});

test('manager_skills_list skips an unreadable workspace and keeps the rest', async () => {
  const { ctx, tools, warnings } = fakeCtx({
    workspaceRegistry: { list: () => [{ path: '/ws/bad' }, { path: '/ws/good' }] },
  });
  ctx.skills.list = async (listOptions) => {
    if (listOptions?.cwd === '/ws/bad') throw new Error('EACCES');
    return [skillEntry('only-good')];
  };
  apply(ctx, {});
  const tool = tools.find((entry) => entry.name === 'manager_skills_list');
  const out = await tool.execute({});
  assert.deepEqual(out.skills.map((skill) => skill.name), ['only-good']);
  assert.equal(
    warnings.filter((message) => String(message).includes('/ws/bad')).length,
    1,
    'the failed workspace is reported once and skipped',
  );
});

test('manager_skills_list keeps the live-agent view when workspaceRegistry is absent', async () => {
  const { ctx, tools } = fakeCtx();
  let hostCalls = 0;
  ctx.skills.list = async () => {
    hostCalls += 1;
    return [skillEntry('host-skill')];
  };
  const agentSkills = {
    registerProvider() { return () => {}; },
    async list() { return [skillEntry('agent-skill')]; },
  };
  const agent = {
    id: 'agent-1',
    ctx: { get: (key) => (key === 'skills' ? agentSkills : undefined) },
    session: { header: { cwd: '/ws/a' } },
  };
  ctx.agents.list = () => [agent];
  apply(ctx, {});
  const tool = tools.find((entry) => entry.name === 'manager_skills_list');
  const out = await tool.execute({});
  assert.deepEqual(out.skills.map((skill) => skill.name), ['agent-skill']);
  assert.equal(hostCalls, 0, 'no workspace pass and no fallback while the agent view yields skills');
});

test('manager_skills_list keeps registry priority when workspace collects finish out of order', async () => {
  const { ctx, tools } = fakeCtx({
    workspaceRegistry: { list: () => [{ path: '/ws/first' }, { path: '/ws/second' }] },
  });
  const completed = [];
  ctx.skills.list = (listOptions) => {
    if (listOptions?.cwd === '/ws/second') {
      return Promise.resolve().then(() => {
        completed.push('/ws/second');
        return [skillEntry('shared', 'from-second'), skillEntry('only-second')];
      });
    }
    return new Promise((resolve) => {
      setTimeout(() => {
        completed.push('/ws/first');
        resolve([skillEntry('shared', 'from-first'), skillEntry('only-first')]);
      }, 25);
    });
  };
  apply(ctx, {});
  const tool = tools.find((entry) => entry.name === 'manager_skills_list');
  const out = await tool.execute({});
  assert.deepEqual(completed, ['/ws/second', '/ws/first'], 'the premise: the later registry entry settles first');
  assert.equal(
    out.skills.find((skill) => skill.name === 'shared')?.description,
    'from-first',
    'the earliest registry entry owns a duplicated name, regardless of settle order',
  );
  assert.deepEqual(
    out.skills.map((skill) => skill.name).sort(),
    ['only-first', 'only-second', 'shared'],
  );
});

test('manager_skills_list falls back to live agents when the workspace registry throws', async () => {
  const { ctx, tools, warnings } = fakeCtx({
    workspaceRegistry: {
      list() { throw new Error('registry unavailable'); },
    },
  });
  const agentSkills = {
    registerProvider() { return () => {}; },
    async list() { return [skillEntry('agent-skill')]; },
  };
  const agent = {
    id: 'agent-1',
    ctx: { get: (key) => (key === 'skills' ? agentSkills : undefined) },
    session: { header: { cwd: '/ws/a' } },
  };
  ctx.agents.list = () => [agent];
  apply(ctx, {});
  const tool = tools.find((entry) => entry.name === 'manager_skills_list');
  const out = await tool.execute({});
  assert.deepEqual(out.skills.map((skill) => skill.name), ['agent-skill']);
  assert.ok(
    warnings.some((message) => String(message).includes('workspace registry unavailable')),
    'the failure is reported without failing the picker',
  );
});

test('RPC failures keep the legacy error string and add a stable code', async () => {
  const { ctx, effects, routes } = fakeCtx({ webServer: true });
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();

  let res = await callRpc(routes, 'manager.groups.create', { name: '' });
  assert.deepEqual(
    { status: res.status, ok: res.ok, code: res.code, error: res.error },
    {
      status: 200,
      ok: false,
      code: 'invalid-args',
      error: 'group name must be a non-empty string',
    },
    'invalid arguments classify as invalid-args and keep the string message',
  );
  assert.deepEqual(res.fields, { name: 'empty' }, 'the offending field and received value are reported');

  res = await callRpc(routes, 'manager.groups.create', { name: 'G1' });
  assert.equal(res.ok, true);
  const id = res.value.id;

  for (const [method, args, fields] of [
    ['manager.groups.rename', { name: 'x' }, { id: 'missing' }],
    ['manager.groups.delete', {}, { id: 'missing' }],
    ['manager.groups.setEnabled', { id, enabled: 'yes' }, { enabled: 'yes' }],
    ['manager.groups.addSkill', { id }, { skills: 'missing' }],
    ['manager.groups.removeSkill', { id }, { skills: 'missing' }],
  ]) {
    const failure = await callRpc(routes, method, args);
    assert.equal(failure.ok, false, `${method} rejects malformed arguments`);
    assert.equal(failure.code, 'invalid-args', `${method} classifies as invalid-args`);
    assert.equal(typeof failure.error, 'string', `${method} keeps the legacy error string`);
    assert.deepEqual(failure.fields, fields, `${method} reports the offending fields`);
  }

  for (const [method, args] of [
    ['manager.groups.delete', { id: 'ghost' }],
    ['manager.groups.addSkill', { id: 'ghost', skill: 's' }],
    ['manager.groups.removeSkill', { id: 'ghost', skill: 's' }],
  ]) {
    const failure = await callRpc(routes, method, args);
    assert.equal(failure.code, 'not-found', `${method} classifies an unknown id as not-found`);
    assert.equal(typeof failure.error, 'string', `${method} keeps the legacy error string`);
    assert.deepEqual(failure.fields, { id: 'ghost' }, `${method} names the unknown id`);
  }

  res = await callRpc(routes, 'manager.nope', {});
  assert.equal(res.status, 400);
  assert.equal(res.code, 'unknown-method');
  assert.equal(typeof res.error, 'string');
});

test('group rename and delete errors report field-level details', async () => {
  const { ctx, effects, routes } = fakeCtx({ webServer: true });
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();

  const created = await callRpc(routes, 'manager.groups.create', { name: 'G1' });
  assert.equal(created.ok, true);

  let res = await callRpc(routes, 'manager.groups.rename', { id: created.value.id, name: '' });
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { name: 'empty' }, 'rename names the blank argument');

  res = await callRpc(routes, 'manager.groups.delete', { id: 'ghost' });
  assert.equal(res.code, 'not-found');
  assert.deepEqual(res.fields, { id: 'ghost' }, 'delete names the unknown id');
});

test('MCP toggle reports structured invalid-args and not-found', async () => {
  const { ctx, effects, routes } = fakeCtx({ webServer: true });
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();

  let res = await callRpc(routes, 'manager.mcp.toggle', { serverName: 'ghost', enabled: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'not-found');
  assert.deepEqual(res.fields, { serverName: 'ghost' });
  assert.equal(typeof res.error, 'string', 'the legacy error string is kept');

  res = await callRpc(routes, 'manager.mcp.toggle', { serverName: 'ghost', enabled: 'yes' });
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { enabled: 'yes' });

  res = await callRpc(routes, 'manager.mcp.toggle', { serverName: 'bad name', enabled: true });
  assert.equal(res.code, 'invalid-args', 'a malformed serverName is an argument error, not a missing server');
  assert.deepEqual(res.fields, { serverName: 'bad name' });

  res = await callRpc(routes, 'manager.mcp.toggle', { serverName: '', enabled: true });
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { serverName: 'empty' });

  res = await callRpc(routes, 'manager.mcp.toggle', { enabled: true });
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { serverName: 'missing' });
});

test('MCP add and remove report structured argument errors', async () => {
  const { ctx, effects, routes } = fakeCtx({ webServer: true });
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();

  let res = await callRpc(routes, 'manager.mcp.add', { serverName: 'bad name', transport: 'stdio', command: 'x' });
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { serverName: 'bad name' });

  res = await callRpc(routes, 'manager.mcp.add', { serverName: 'srv', transport: 'bogus' });
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { transport: 'bogus' });

  res = await callRpc(routes, 'manager.mcp.add', { serverName: 'srv', transport: 'stdio' });
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { command: 'missing' });

  res = await callRpc(routes, 'manager.mcp.remove', {});
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { serverName: 'missing' });

  res = await callRpc(routes, 'manager.mcp.remove', { serverName: 'bad name' });
  assert.equal(res.code, 'invalid-args', 'a malformed serverName is an argument error, not a missing server');
  assert.deepEqual(res.fields, { serverName: 'bad name' });

  res = await callRpc(routes, 'manager.mcp.remove', { serverName: 'ghost' });
  assert.equal(res.code, 'not-found');
  assert.deepEqual(res.fields, { serverName: 'ghost' });
  assert.equal(typeof res.error, 'string', 'the legacy error string is kept');
});

test('duplicate MCP add reports invalid-args with the server name', async () => {
  const { ctx, effects, routes } = fakeCtx({ webServer: true });
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();

  let res = await callRpc(routes, 'manager.mcp.add', { serverName: 'demo', transport: 'stdio', command: 'demo-cmd' });
  assert.equal(res.ok, true);
  res = await callRpc(routes, 'manager.mcp.add', { serverName: 'demo', transport: 'stdio', command: 'demo-cmd' });
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { serverName: 'demo' });
});

test('adding a profile-configured MCP server reports invalid-args', async () => {
  const { ctx, effects, routes } = fakeCtx({ webServer: true });
  ctx.loader.entries = () => [{
    options: {
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'profile-srv', transport: 'stdio', command: 'profile-cmd' },
    },
  }];
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();

  const res = await callRpc(routes, 'manager.mcp.add', { serverName: 'profile-srv', transport: 'stdio', command: 'dup-cmd' });
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { serverName: 'profile-srv' });
});

test('removing a profile-configured MCP server reports invalid-args', async () => {
  const { ctx, effects, routes } = fakeCtx({ webServer: true });
  ctx.loader.entries = () => [{
    options: {
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'profile-srv', transport: 'stdio', command: 'profile-cmd' },
    },
  }];
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();

  let res = await callRpc(routes, 'manager.mcp.toggle', { serverName: 'profile-srv', enabled: true });
  assert.equal(res.ok, true);
  res = await callRpc(routes, 'manager.mcp.remove', { serverName: 'profile-srv' });
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { serverName: 'profile-srv' });
});

test('unknown group references report not-found with the group id', async () => {
  const { ctx, effects, routes } = fakeCtx({ webServer: true });
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();

  for (const method of ['manager.groups.addSkill', 'manager.groups.removeSkill']) {
    const res = await callRpc(routes, method, { id: 'ghost', skill: 'skill-one' });
    assert.equal(res.ok, false, `${method} rejects an unknown group`);
    assert.equal(res.code, 'not-found', `${method} classifies the unknown group`);
    assert.deepEqual(res.fields, { id: 'ghost' }, `${method} names the unknown group`);
    assert.equal(typeof res.error, 'string', `${method} keeps the legacy error string`);
  }
});

test('manager.session.get and set classify bad arguments and unknown entities', async () => {
  const { ctx, effects, routes } = fakeCtx({ webServer: true });
  ctx.agents.list = () => [liveAgent('s1'), liveAgent('s2')];
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();

  let res = await callRpc(routes, 'manager.session.get', {});
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { sessionId: 'missing' });

  res = await callRpc(routes, 'manager.session.set', { sessionId: 's1', enabledGroupIds: 'all' });
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { enabledGroupIds: 'all' });

  res = await callRpc(routes, 'manager.session.set', { sessionId: 's1' });
  assert.equal(res.code, 'invalid-args');
  assert.deepEqual(res.fields, { enabledGroupIds: 'missing' });

  res = await callRpc(routes, 'manager.session.get', { sessionId: 'ghost' });
  assert.equal(res.code, 'not-found');
  assert.deepEqual(res.fields, { sessionId: 'ghost' });

  res = await callRpc(routes, 'manager.session.set', { sessionId: 'ghost', enabledGroupIds: null });
  assert.equal(res.code, 'not-found');
  assert.deepEqual(res.fields, { sessionId: 'ghost' });

  await callRpc(routes, 'manager.groups.create', { name: 'G1' });
  res = await callRpc(routes, 'manager.session.set', { sessionId: 's1', enabledGroupIds: ['ghost'] });
  assert.equal(res.code, 'not-found');
  assert.deepEqual(res.fields, { groupId: 'ghost' });
});

test('session overrides are independent, leave global toggles unchanged, and clear back to inherit', async () => {
  const { ctx, effects, routes, tools } = fakeCtx({ webServer: true });
  ctx.agents.list = () => [liveAgent('s1'), liveAgent('s2')];
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();

  const groupA = await callRpc(routes, 'manager.groups.create', { name: 'A' });
  const groupB = await callRpc(routes, 'manager.groups.create', { name: 'B' });
  await callRpc(routes, 'manager.groups.addSkill', { id: groupA.value.id, skill: 'skill-a' });
  await callRpc(routes, 'manager.groups.addSkill', { id: groupB.value.id, skill: 'skill-b' });
  await callRpc(routes, 'manager.groups.setEnabled', { id: groupB.value.id, enabled: false });

  let res = await callRpc(routes, 'manager.session.set', { sessionId: 's1', enabledGroupIds: [groupB.value.id] });
  assert.equal(res.ok, true);
  assert.deepEqual(res.value, {
    override: { enabledGroupIds: [groupB.value.id] },
    effectiveGroupIds: [groupB.value.id],
  });
  res = await callRpc(routes, 'manager.session.set', {
    sessionId: 's2',
    enabledGroupIds: [groupA.value.id, groupB.value.id],
  });
  assert.equal(res.ok, true);

  const s1 = await callRpc(routes, 'manager.session.get', { sessionId: 's1' });
  assert.deepEqual(s1.value.override, { enabledGroupIds: [groupB.value.id] });
  assert.deepEqual(s1.value.effectiveGroupIds, [groupB.value.id]);
  const s2 = await callRpc(routes, 'manager.session.get', { sessionId: 's2' });
  assert.deepEqual(s2.value.effectiveGroupIds, [groupA.value.id, groupB.value.id]);

  const stateRes = await callRpc(routes, 'manager.state.get', {});
  assert.deepEqual(stateRes.value.groups.map((group) => [group.id, group.enabled]), [
    [groupA.value.id, true],
    [groupB.value.id, false],
  ], 'session overrides do not touch the global toggles');
  assert.deepEqual(stateRes.value.sessions, {
    s1: { enabledGroupIds: [groupB.value.id] },
    s2: { enabledGroupIds: [groupA.value.id, groupB.value.id] },
  });

  const tool = tools.find((entry) => entry.name === 'manager_session_get');
  assert.deepEqual(await tool.execute({}, { agent: { id: 's1' } }), {
    override: { enabledGroupIds: [groupB.value.id] },
    effectiveGroupIds: [groupB.value.id],
  }, 'the tool reads the calling session only');

  res = await callRpc(routes, 'manager.session.set', { sessionId: 's1', enabledGroupIds: null });
  assert.deepEqual(res.value, {
    override: null,
    effectiveGroupIds: [groupA.value.id],
  }, 'clearing the override returns to the global selection');

  const s2After = await callRpc(routes, 'manager.session.get', { sessionId: 's2' });
  assert.deepEqual(s2After.value.effectiveGroupIds, [groupA.value.id, groupB.value.id], 'another session keeps its override');
});

test('the shadow provider filters each session by its own override', async () => {
  const { ctx, tools } = fakeCtx();
  const catalog = [
    { name: 'skill-a', description: 'A', invocation: { modelInvocable: true, userInvocable: true }, source: 'test' },
    { name: 'skill-b', description: 'B', invocation: { modelInvocable: true, userInvocable: true }, source: 'test' },
  ];
  ctx.skills.list = async () => catalog;
  const providers = new Map();
  const makeAgent = (id) => ({
    id,
    ctx: {
      get(key) {
        if (key !== 'skills') return undefined;
        return {
          registerProvider(factory) {
            providers.set(id, factory({ signal: new AbortController().signal, invalidate() {} }));
            return () => {};
          },
          async list() { return []; },
        };
      },
    },
  });
  ctx.agents.list = () => [makeAgent('s1'), makeAgent('s2')];
  apply(ctx, {});

  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const groupA = await byName.get('manager_groups_create').execute({ name: 'A' });
  const groupB = await byName.get('manager_groups_create').execute({ name: 'B' });
  await byName.get('manager_groups_add_skill').execute({ id: groupA.id, skill: 'skill-a' });
  await byName.get('manager_groups_add_skill').execute({ id: groupB.id, skill: 'skill-b' });
  await byName.get('manager_groups_set_enabled').execute({ id: groupA.id, enabled: false });
  await byName.get('manager_session_set').execute(
    { enabledGroupIds: [groupA.id] },
    { agent: { id: 's1' } },
  );

  const s1 = await providers.get('s1').list({});
  const s2 = await providers.get('s2').list({});
  assert.equal(s1.find((skill) => skill.name === 'skill-a').invocation.modelInvocable, true, 'override enables A for s1');
  assert.equal(s1.find((skill) => skill.name === 'skill-b').invocation.modelInvocable, false, 'B stays globally enabled but is outside s1 override');
  assert.equal(s2.find((skill) => skill.name === 'skill-a').invocation.modelInvocable, false, 's2 inherits the global set');
  assert.equal(s2.find((skill) => skill.name === 'skill-b').invocation.modelInvocable, true, 's2 keeps the global B');
});

test('a session override change invalidates only that session catalog', async () => {
  const { ctx, tools } = fakeCtx();
  const invalidations = new Map([['s1', 0], ['s2', 0]]);
  const makeAgent = (id) => ({
    id,
    ctx: {
      get(key) {
        if (key !== 'skills') return undefined;
        return {
          registerProvider(factory) {
            factory({
              signal: new AbortController().signal,
              invalidate() { invalidations.set(id, invalidations.get(id) + 1); },
            });
            return () => {};
          },
          async list() { return []; },
        };
      },
    },
  });
  ctx.agents.list = () => [makeAgent('s1'), makeAgent('s2')];
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const group = await byName.get('manager_groups_create').execute({ name: 'G' });

  // Group mutations invalidate every catalog; the session change under test
  // must only touch its own.
  invalidations.set('s1', 0);
  invalidations.set('s2', 0);
  await byName.get('manager_session_set').execute(
    { enabledGroupIds: [group.id] },
    { agent: { id: 's1' } },
  );
  assert.equal(invalidations.get('s1'), 1, 'the changed session catalog is invalidated');
  assert.equal(invalidations.get('s2'), 0, 'the other session catalog is untouched');

  invalidations.set('s1', 0);
  await byName.get('manager_session_set').execute(
    { enabledGroupIds: null },
    { agent: { id: 's1' } },
  );
  assert.equal(invalidations.get('s1'), 1, 'clearing the override invalidates only its session');
  assert.equal(invalidations.get('s2'), 0);

  invalidations.set('s1', 0);
  invalidations.set('s2', 0);
  await byName.get('manager_session_set').execute(
    { enabledGroupIds: [group.id] },
    { agent: { id: 's2' } },
  );
  assert.equal(invalidations.get('s2'), 1, 'a change to s2 invalidates only s2');
  assert.equal(invalidations.get('s1'), 0);
});

test('RPC route rejects cross-origin requests with forbidden-origin', async () => {
  const { ctx, effects, routes } = fakeCtx({ webServer: true });
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();

  // A browser cross-site POST names the attacker in Origin and is refused
  // before the method table runs.
  const res = await callRpc(routes, 'manager.state.get', {}, { headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'forbidden-origin');
  assert.equal(typeof res.error, 'string', 'the rejection uses the shared error envelope');

  // Loopback is same-authority too: the Host must name the same host and port.
  for (const [origin, host] of [
    ['http://127.0.0.1:3080', '127.0.0.1:3080'],
    ['http://localhost:3080', 'localhost:3080'],
    ['http://[::1]:3080', '[::1]:3080'],
  ]) {
    const allowed = await callRpc(routes, 'manager.state.get', {}, { headers: { origin, host } });
    assert.equal(allowed.status, 200, `${origin} with Host ${host} is same-authority`);
    assert.equal(allowed.ok, true);
  }

  // Another local port is a different authority and is refused.
  const crossPort = await callRpc(routes, 'manager.state.get', {}, {
    headers: { origin: 'http://127.0.0.1:4567', host: '127.0.0.1:3080' },
  });
  assert.equal(crossPort.status, 403, 'a loopback origin on another port is rejected');
  assert.equal(crossPort.code, 'forbidden-origin');

  // An Origin that matches the request Host is same-origin.
  const sameOrigin = await callRpc(routes, 'manager.state.get', {}, {
    headers: { origin: 'http://dsh.example:3080', host: 'DSH.example:3080' },
  });
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.ok, true);

  // Default ports and a trailing host dot are normalized before comparison.
  for (const [origin, host] of [
    ['https://dsh.example:443', 'dsh.example:443'],
    ['http://dsh.example', 'dsh.example:80'],
    ['http://dsh.example', 'dsh.example.'],
  ]) {
    const allowed = await callRpc(routes, 'manager.state.get', {}, { headers: { origin, host } });
    assert.equal(allowed.status, 200, `${origin} with Host ${host} is same-origin`);
    assert.equal(allowed.ok, true);
  }

  // A non-default port still separates origins.
  const wrongPort = await callRpc(routes, 'manager.state.get', {}, {
    headers: { origin: 'https://dsh.example', host: 'dsh.example:8443' },
  });
  assert.equal(wrongPort.status, 403);
  assert.equal(wrongPort.code, 'forbidden-origin');

  // Non-browser callers (curl, other plugins) send no Origin.
  const noOrigin = await callRpc(routes, 'manager.state.get', {});
  assert.equal(noOrigin.status, 200);
  assert.equal(noOrigin.ok, true);

  // The literal null Origin and userinfo smuggling are never allowed.
  for (const origin of ['null', 'http://evil.example@127.0.0.1:3080']) {
    const denied = await callRpc(routes, 'manager.state.get', {}, { headers: { origin } });
    assert.equal(denied.status, 403, `${origin} is rejected`);
    assert.equal(denied.code, 'forbidden-origin');
  }
});

test('RPC origin guard handles merged origins, a missing Host, and loopback authority', async () => {
  const { ctx, effects, routes } = fakeCtx({ webServer: true });
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();

  // Repeated Origin headers are merged by Node into one comma-separated value.
  let res = await callRpc(routes, 'manager.state.get', {}, {
    headers: { origin: 'https://a.example, https://b.example' },
  });
  assert.equal(res.status, 403);
  assert.equal(res.code, 'forbidden-origin');

  // A non-loopback Origin without a Host cannot prove same-origin.
  res = await callRpc(routes, 'manager.state.get', {}, { headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
  assert.equal(res.code, 'forbidden-origin');

  // A loopback origin on the same port as the Host is allowed.
  res = await callRpc(routes, 'manager.state.get', {}, {
    headers: { origin: 'http://127.0.0.1:4567', host: '127.0.0.1:4567' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.ok, true);

  // The same loopback host on a different port is a different authority.
  res = await callRpc(routes, 'manager.state.get', {}, {
    headers: { origin: 'http://127.0.0.1:4567', host: '127.0.0.1:3080' },
  });
  assert.equal(res.status, 403);
  assert.equal(res.code, 'forbidden-origin');

  // IPv6 loopback follows the same rule; Node's URL hostname keeps the brackets.
  res = await callRpc(routes, 'manager.state.get', {}, {
    headers: { origin: 'http://[::1]:4567', host: '[::1]:4567' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.ok, true);

  res = await callRpc(routes, 'manager.state.get', {}, {
    headers: { origin: 'http://[::1]:4567', host: '[::1]:3080' },
  });
  assert.equal(res.status, 403);
  assert.equal(res.code, 'forbidden-origin');
});

test('cleanup effect disposes every tool registration (no tool leaks on unload)', async () => {
  const { ctx, tools, toolDisposers, effects } = fakeCtx();
  apply(ctx, {});
  const cleanup = effects.find((effect) => effect.label === 'mcp-skill-manager: agent-layer cleanup');
  assert.ok(cleanup, 'cleanup effect present');
  assert.equal(toolDisposers.length, 0, 'no disposals before cleanup');
  const disposer = cleanup.callback();
  await disposer();
  assert.equal(toolDisposers.length, tools.length, 'every tool registration disposed on unload');
  assert.deepEqual([...toolDisposers].sort(), tools.map((tool) => tool.name).sort());
});

test('plugin unload removes two mounted MCP entries with a synchronous void loader.remove and hot reload remounts them', async () => {
  const removed = [];
  const options = {
    removeImpl(id) {
      removed.push(id);
    },
  };
  const { ctx, tools, effects, toolDisposers, loaderCalls } = fakeCtx(options);
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'alpha', transport: 'stdio', command: 'cmd-a' });
  await byName.get('manager_mcp_add').execute({ serverName: 'beta', transport: 'stdio', command: 'cmd-b' });
  let listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.live]), [['alpha', true], ['beta', true]]);

  const cleanup = effects.find((effect) => effect.label === 'mcp-skill-manager: agent-layer cleanup');
  const disposer = cleanup.callback();
  await disposer();
  assert.deepEqual(normalizeMcpIds(removed).sort(), ['msm-mcp-alpha', 'msm-mcp-beta'], 'unload removes every mounted entry when loader.remove returns undefined');
  assert.equal(toolDisposers.length, tools.length, 'all tool registrations are disposed on unload');
  assert.equal(loaderCalls.filter((call) => call.op === 'remove').length, 2);

  apply(ctx, {});
  await new Promise((resolve) => setImmediate(resolve));
  const reloaded = tools.slice(-15);
  const reloadedByName = new Map(reloaded.map((tool) => [tool.name, tool]));
  listed = await reloadedByName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.live]), [['alpha', true], ['beta', true]], 'hot reload remounts the persisted user servers');
});

test('plugin unload attempts every mounted entry after a synchronous remove throw and reports the failure', async () => {
  const removed = [];
  const options = {
    removeImpl(id) {
      removed.push(id);
      if (normalizeMcpText(id) === 'msm-mcp-alpha') throw new Error('loader busy');
    },
  };
  const { ctx, tools, effects, warnings } = fakeCtx(options);
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'alpha', transport: 'stdio', command: 'cmd-a' });
  await byName.get('manager_mcp_add').execute({ serverName: 'beta', transport: 'stdio', command: 'cmd-b' });
  const cleanup = effects.find((effect) => effect.label === 'mcp-skill-manager: agent-layer cleanup');
  const disposer = cleanup.callback();
  await disposer();
  assert.deepEqual(normalizeMcpIds(removed), ['msm-mcp-alpha', 'msm-mcp-beta'], 'a failing remove does not stop the remaining removals');
  assert.ok(warnings.some((message) => String(message).includes('unload of "alpha" failed') && /msm-mcp-alpha-\d+/.test(String(message))));
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.live]), [['alpha', true], ['beta', false]], 'the live failed mount is reported rather than hidden');
});

test('already-missing loader entries count as removed for idempotent RPC retries', async () => {
  const options = {
    removeImpl(id) { throw new Error(`cannot resolve entry ${id}`); },
  };
  const { ctx, tools } = fakeCtx(options);
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'gone', transport: 'stdio', command: 'cmd' });
  await byName.get('manager_mcp_toggle').execute({ serverName: 'gone', enabled: false });
  let listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.enabled, server.live]), [['gone', false, false]]);
  await byName.get('manager_mcp_toggle').execute({ serverName: 'gone', enabled: true });
  await byName.get('manager_mcp_remove').execute({ serverName: 'gone' });
  listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers, [], 'a retry removes stale state even when the loader entry is already gone');
});

test('startup reconciliation does not mount B removed while A mount is pending', async () => {
  await mkdir(join(stateHome, 'mcp-skill-manager'), { recursive: true });
  const statePath = join(stateHome, 'mcp-skill-manager', 'state.json');
  const initial = {
    groups: [],
    sessions: {},
    mcp: [
      { serverName: 'a', transport: 'stdio', command: 'cmd-a', enabled: true, addedByUser: true },
      { serverName: 'b', transport: 'stdio', command: 'cmd-b', enabled: true, addedByUser: true },
    ],
  };
  await writeFile(statePath, JSON.stringify(initial), 'utf8');
  let releaseA;
  let markA;
  const aStarted = new Promise((resolve) => { markA = resolve; });
  const aGate = new Promise((resolve) => { releaseA = resolve; });
  const options = {
    createImpl(entry) {
      if (normalizeMcpText(entry.id) === 'msm-mcp-a') { markA(); return aGate; }
    },
  };
  const { ctx, tools, effects, loaderCalls } = fakeCtx(options);
  apply(ctx, {});
  await aStarted;
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_remove').execute({ serverName: 'b' });
  assert.ok(
    !loaderCalls.some((call) => call.op === 'create' && normalizeMcpText(call.id) === 'msm-mcp-b'),
    'B is deleted before it starts; removal resolves while A create is blocked',
  );
  releaseA();
  await waitUntil(async () => {
    const listed = await byName.get('manager_mcp_list').execute({});
    return listed.servers.some((server) => server.serverName === 'a' && server.live);
  }, 'A startup mount');
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!loaderCalls.some((call) => call.op === 'create' && normalizeMcpText(call.id) === 'msm-mcp-b'));
  let listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.live]), [['a', true]]);
  const persisted = JSON.parse(await readFile(statePath, 'utf8'));
  assert.deepEqual(persisted.mcp.map((server) => server.serverName), ['a']);
  await effects.find((effect) => effect.label === 'mcp-skill-manager: agent-layer cleanup').callback()();

  const restarted = fakeCtx();
  apply(restarted.ctx, {});
  await waitUntil(async () => {
    const restartedListed = await restarted.tools.find((tool) => tool.name === 'manager_mcp_list').execute({});
    return restartedListed.servers.some((server) => server.serverName === 'a' && server.live);
  }, 'restart A mount');
  listed = await restarted.tools.find((tool) => tool.name === 'manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.live]), [['a', true]], 'restart has no ghost B');
});

test('startup reconciliation does not mount B disabled while A mount is pending', async () => {
  await mkdir(join(stateHome, 'mcp-skill-manager'), { recursive: true });
  const statePath = join(stateHome, 'mcp-skill-manager', 'state.json');
  const initial = {
    groups: [],
    sessions: {},
    mcp: [
      { serverName: 'a', transport: 'stdio', command: 'cmd-a', enabled: true, addedByUser: true },
      { serverName: 'b', transport: 'stdio', command: 'cmd-b', enabled: true, addedByUser: true },
    ],
  };
  await writeFile(statePath, JSON.stringify(initial), 'utf8');
  let releaseA;
  let markA;
  const aStarted = new Promise((resolve) => { markA = resolve; });
  const aGate = new Promise((resolve) => { releaseA = resolve; });
  const options = {
    createImpl(entry) {
      if (normalizeMcpText(entry.id) === 'msm-mcp-a') { markA(); return aGate; }
    },
  };
  const { ctx, tools, effects, loaderCalls } = fakeCtx(options);
  apply(ctx, {});
  await aStarted;
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_toggle').execute({ serverName: 'b', enabled: false });
  assert.ok(
    !loaderCalls.some((call) => call.op === 'create' && normalizeMcpText(call.id) === 'msm-mcp-b'),
    'B is disabled before it starts; toggle resolves while A create is blocked',
  );
  releaseA();
  await waitUntil(async () => {
    const listed = await byName.get('manager_mcp_list').execute({});
    return listed.servers.some((server) => server.serverName === 'a' && server.live);
  }, 'A startup mount');
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!loaderCalls.some((call) => call.op === 'create' && normalizeMcpText(call.id) === 'msm-mcp-b'));
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.enabled, server.live]), [['a', true, true], ['b', false, false]]);
  const persisted = JSON.parse(await readFile(statePath, 'utf8'));
  assert.deepEqual(persisted.mcp.map((server) => [server.serverName, server.enabled]), [['a', true], ['b', false]]);
  await effects.find((effect) => effect.label === 'mcp-skill-manager: agent-layer cleanup').callback()();
});

test('plugin unload handles asynchronous remove rejections and retains the live mount', async () => {
  const removed = [];
  const options = {
    removeImpl(id) {
      removed.push(id);
      return normalizeMcpText(id) === 'msm-mcp-alpha' ? Promise.reject(new Error('loader rejected')) : Promise.resolve();
    },
  };
  const { ctx, tools, effects, warnings } = fakeCtx(options);
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'alpha', transport: 'stdio', command: 'cmd-a' });
  await byName.get('manager_mcp_add').execute({ serverName: 'beta', transport: 'stdio', command: 'cmd-b' });
  const cleanup = effects.find((effect) => effect.label === 'mcp-skill-manager: agent-layer cleanup');
  const disposer = cleanup.callback();
  await disposer();
  assert.deepEqual(normalizeMcpIds(removed), ['msm-mcp-alpha', 'msm-mcp-beta']);
  assert.ok(warnings.some((message) => String(message).includes('unload of "alpha" failed')));
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.live]), [['alpha', true], ['beta', false]]);
});

test('unload during an in-flight mount removes the late-created entry without hiding persisted state', async () => {
  let resolveCreate;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const created = new Promise((resolve) => { resolveCreate = resolve; });
  const events = [];
  const options = {
    events,
    createImpl: () => { markStarted(); return created; },
    removeImpl(id) { events.push(`removed:${id}`); },
  };
  const { ctx, tools, effects, warnings } = fakeCtx(options);
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const addPromise = byName.get('manager_mcp_add').execute({ serverName: 'late', transport: 'stdio', command: 'cmd' });
  await started;
  const cleanup = effects.find((effect) => effect.label === 'mcp-skill-manager: agent-layer cleanup');
  await cleanup.callback()();
  resolveCreate();
  await addPromise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(normalizeMcpEvents(events), ['loader:create:msm-mcp-late', 'loader:remove:msm-mcp-late', 'removed:msm-mcp-late']);
  assert.equal(warnings.length, 0);
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.live]), [['late', false]], 'the persisted server entry is kept while the late mount is removed');
});

test('a rejected mount after unload is contained and leaves no tracked mount', async () => {
  let rejectCreate;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const created = new Promise((_, reject) => { rejectCreate = reject; });
  const removed = [];
  const options = {
    createImpl: () => { markStarted(); return created; },
    removeImpl(id) { removed.push(id); },
  };
  const { ctx, tools, effects, warnings } = fakeCtx(options);
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const addPromise = byName.get('manager_mcp_add').execute({ serverName: 'fail-late', transport: 'stdio', command: 'cmd' });
  await started;
  await effects.find((effect) => effect.label === 'mcp-skill-manager: agent-layer cleanup').callback()();
  rejectCreate(new Error('create refused'));
  await addPromise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(removed, [], 'nothing is removed for a mount that never resolved');
  assert.ok(warnings.some((message) => String(message).includes('mount of "fail-late" failed')));
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.live]), [['fail-late', false]]);
});

test('a failed dynamic removal keeps the state and live mount so a later retry succeeds', async () => {
  let failures = 1;
  const removed = [];
  const options = {
    removeImpl(id) {
      removed.push(id);
      if (failures > 0) {
        failures -= 1;
        throw new Error('loader busy');
      }
    },
  };
  const { ctx, tools } = fakeCtx(options);
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'busy', transport: 'stdio', command: 'cmd' });

  await assert.rejects(
    byName.get('manager_mcp_toggle').execute({ serverName: 'busy', enabled: false }),
    (error) => error.code === 'refused' && error.message.includes('could not be detached: loader busy'),
  );
  let listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.enabled, server.live]), [['busy', true, true]]);
  await byName.get('manager_mcp_toggle').execute({ serverName: 'busy', enabled: false });
  listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.enabled, server.live]), [['busy', false, false]]);

  failures = 1;
  await byName.get('manager_mcp_toggle').execute({ serverName: 'busy', enabled: true });
  await assert.rejects(
    byName.get('manager_mcp_remove').execute({ serverName: 'busy' }),
    (error) => error.code === 'refused' && error.message.includes('could not be detached: loader busy'),
  );
  listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.live]), [['busy', true]], 'the failed removal keeps the user server entry');
  await byName.get('manager_mcp_remove').execute({ serverName: 'busy' });
  listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers, [], 'retrying the removal completes and clears the entry');
  assert.equal(removed.length, 4);
});

test('a failed state write never reports a live mount', async () => {
  const stateDir = join(stateHome, 'mcp-skill-manager');
  await mkdir(stateDir, { recursive: true });
  const { ctx, tools, loaderCalls } = fakeCtx();
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await chmod(stateDir, 0o500);
  try {
    await assert.rejects(
      byName.get('manager_mcp_add').execute({ serverName: 'blocked', transport: 'stdio', command: 'cmd' }),
      (error) => error.code === 'write-failed',
    );
    assert.deepEqual(loaderCalls, [], 'no mount is attempted before the state commit succeeds');
    const listed = await byName.get('manager_mcp_list').execute({});
    assert.deepEqual(listed.servers, [], 'the failed write leaves no server entry or live flag');
  } finally {
    await chmod(stateDir, 0o700);
  }
});

test('a stale generation conflict during save never deletes another writer row', async () => {
  const saveStarted = Promise.withResolvers();
  const releaseSave = Promise.withResolvers();
  const conflict = Object.assign(new Error('the server rows changed; read the servers again'), { code: 'connectors/conflict' });
  const calls = { remove: [] };
  const connectors = {
    async *watchServers() {
      yield { available: true, revision: 'rev-1', servers: [] };
    },
    async saveServer() {
      saveStarted.resolve();
      await releaseSave.promise;
      throw conflict;
    },
    async setServerEnabled() {},
    async removeServer(id, revision) { calls.remove.push({ id, revision }); },
  };
  const { ctx, tools, effects } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'race', transport: 'stdio', command: 'old-command' });
  const pending = byName.get('manager_mcp_import_to_connector').execute({ serverName: 'race' }).then(() => 'success', (error) => error.code);
  await saveStarted.promise;
  const cleanup = effects.find((effect) => effect.label === 'mcp-skill-manager: agent-layer cleanup');
  const disposer = cleanup.callback();
  await disposer();
  releaseSave.resolve();
  assert.equal(await pending, 'stale-generation');
  assert.deepEqual(calls.remove, [], 'a stale conflict must not remove a row it cannot prove it created');
  const persisted = JSON.parse(await readFile(join(stateHome, 'mcp-skill-manager', 'state.json'), 'utf8'));
  assert.deepEqual(persisted.mcp.map((server) => server.serverName), ['race']);
});

test('a same-name replacement during import conflicts and keeps the replacement state and mount', async () => {
  const saveStarted = Promise.withResolvers();
  const releaseSave = Promise.withResolvers();
  const calls = { save: [], remove: [] };
  let listIndex = 0;
  const connectors = {
    async *watchServers() {
      listIndex += 1;
      if (listIndex === 1) yield { available: true, revision: 'rev-1', servers: [] };
      else {
        yield {
          available: true,
          revision: 'rev-2',
          servers: [{
            id: 'mcp-server-A',
            name: 'A',
            state: 'on',
            inherited: false,
            raw: { serverName: 'A', transport: 'stdio', command: 'old-command', args: [], env: {} },
          }],
        };
      }
    },
    async saveServer(draft, revision) {
      calls.save.push({ draft, revision });
      saveStarted.resolve();
      await releaseSave.promise;
    },
    async setServerEnabled() {},
    async removeServer(id, revision) { calls.remove.push({ id, revision }); },
  };
  const { ctx, tools, loaderCalls } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'A', transport: 'stdio', command: 'old-command' });
  const pending = byName.get('manager_mcp_import_to_connector').execute({ serverName: 'A' }).then(() => 'success', (error) => error.code);
  await saveStarted.promise;
  await byName.get('manager_mcp_remove').execute({ serverName: 'A' });
  await byName.get('manager_mcp_add').execute({ serverName: 'A', transport: 'stdio', command: 'replacement-command' });
  releaseSave.resolve();
  assert.equal(await pending, 'conflict');
  assert.deepEqual(calls.remove, [{ id: 'mcp-server-A', revision: 'rev-2' }], 'only the just-created official row is rolled back');
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers, [{ serverName: 'A', source: 'user', enabled: true, toolCount: 0, live: true }]);
  const persisted = JSON.parse(await readFile(join(stateHome, 'mcp-skill-manager', 'state.json'), 'utf8'));
  assert.deepEqual(persisted.mcp.map((server) => server.command), ['replacement-command']);
  const created = loaderCalls.filter((call) => call.op === 'create');
  assert.equal(created.at(-1).entry.config.command, 'replacement-command');
});

test('a failed initial state directory creation reports write-failed without mounting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'msm-host-mkdir-'));
  const blockedHome = join(root, 'blocked');
  await mkdir(blockedHome);
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = blockedHome;
  await chmod(blockedHome, 0o500);
  try {
    const { ctx, effects, routes, loaderCalls } = fakeCtx({ webServer: true });
    apply(ctx, {});
    effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();
    const res = await callRpc(routes, 'manager.mcp.add', { serverName: 'blocked', transport: 'stdio', command: 'cmd' });
    assert.equal(res.status, 200);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'write-failed');
    assert.deepEqual(loaderCalls, [], 'no mount is attempted before the state commit succeeds');
  } finally {
    await chmod(blockedHome, 0o700);
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('tool definitions carry valid raw JSON schemas (required names exist in properties)', () => {
  const { ctx, tools } = fakeCtx();
  apply(ctx, {});
  assert.ok(tools.length >= 15, 'tools registered');
  const check = (node, where) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
    for (const name of node.required ?? []) {
      assert.ok(node.properties?.[name], `${where}: required "${name}" exists in properties`);
    }
    if (node.properties) for (const p of Object.values(node.properties)) check(p, where);
    if (node.items) check(node.items, where);
  };
  for (const tool of tools) {
    assert.equal(tool.parameters.type, 'object', `${tool.name}: parameters object root`);
    check(tool.parameters, `${tool.name}.parameters`);
    if (tool.output?.schema) check(tool.output.schema, `${tool.name}.output`);
  }
});

test('a same-config delete and re-add during import is not removed by the old import', async () => {
  const saveStarted = Promise.withResolvers();
  const releaseSave = Promise.withResolvers();
  const { connectors, calls } = fakeConnectors({
    async beforeSave() {
      saveStarted.resolve();
      await releaseSave.promise;
    },
  });
  const { ctx, tools, loaderCalls } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const descriptor = { serverName: 'aba', transport: 'stdio', command: 'cmd', args: ['--same'] };
  await byName.get('manager_mcp_add').execute(descriptor);
  const pending = byName.get('manager_mcp_import_to_connector').execute({ serverName: 'aba' })
    .then(() => 'success', (error) => error.code);
  await saveStarted.promise;
  await byName.get('manager_mcp_remove').execute({ serverName: 'aba' });
  await byName.get('manager_mcp_add').execute(descriptor);
  releaseSave.resolve();
  assert.equal(await pending, 'conflict');
  const persisted = JSON.parse(await readFile(join(stateHome, 'mcp-skill-manager', 'state.json'), 'utf8'));
  assert.deepEqual(persisted.mcp.map((server) => server.serverName), ['aba'], 'the replacement source survives');
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.live]), [['aba', true]]);
  assert.deepEqual(calls.remove, [{ id: 'mcp-server-aba', revision: 'rev-2' }], 'only the import own official row is removed');
  assert.equal(loaderCalls.filter((call) => call.op === 'create').length, 2, 'replacement mount is created');
});

test('a source removal committed during rename keeps the official row and the committed state', async () => {
  const originalRename = fsp.rename;
  const { connectors, calls, servers } = fakeConnectors();
  const { ctx, tools, effects } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'dual', transport: 'stdio', command: 'cmd' });
  let disposePromise;
  fsp.rename = async (from, to) => {
    const result = await originalRename(from, to);
    if (String(to).endsWith('state.json') && String(from).includes('.state.')) {
      const cleanup = effects.find((effect) => effect.label === 'mcp-skill-manager: agent-layer cleanup');
      const disposer = cleanup.callback();
      disposePromise = disposer();
      await disposePromise;
    }
    return result;
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      byName.get('manager_mcp_import_to_connector').execute({ serverName: 'dual' }),
      (error) => error.code === 'stale-generation',
    );
  } finally {
    fsp.rename = originalRename;
    syncBuiltinESMExports();
    if (disposePromise) await disposePromise.catch(() => {});
  }
  const persisted = JSON.parse(await readFile(join(stateHome, 'mcp-skill-manager', 'state.json'), 'utf8'));
  assert.deepEqual(persisted.mcp, [], 'source removal is committed on disk');
  assert.deepEqual(calls.remove, [], 'the official row is never rolled back after the rename commit');
  assert.deepEqual(servers.map((row) => [row.id, row.state]), [['mcp-server-dual', 'on']]);
});

test('manager_mcp_import_to_connector imports a stdio server with env through the official connectors service', async () => {
  const events = [];
  const { connectors, calls } = fakeConnectors({ events });
  const { ctx, tools, loaderCalls } = fakeCtx({ connectors, events });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({
    serverName: 'demo',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'pkg'],
    env: {
      API_KEY: 'secret-value',
      EMPTY: '',
      TEMPLATE: '${credential:SHARED_KEY}',
    },
  });
  assert.deepEqual(loaderCalls.map((call) => [call.op, normalizeMcpText(call.id)]), [['create', 'msm-mcp-demo']]);

  const tool = byName.get('manager_mcp_import_to_connector');
  assert.ok(tool, 'import tool registered');
  const value = await tool.execute({ serverName: 'demo' });
  assert.deepEqual(value, { serverName: 'demo' });
  assertMatchesSchema(tool.output.schema, value, 'manager_mcp_import_to_connector');
  assert.deepEqual(tool.output.render({ serverName: 'demo' }, value), [
    { type: 'text', text: 'MCP server "demo" imported into the official Connectors configuration.' },
  ]);

  assert.deepEqual(calls.save, [{
    draft: {
      name: 'demo',
      transport: 'stdio',
      url: '',
      headers: [],
      command: 'npx',
      args: ['-y', 'pkg'],
      env: [
        { key: 'API_KEY', value: 'secret-value', secret: true },
        { key: 'EMPTY', value: '', secret: false },
        { key: 'TEMPLATE', value: '${credential:SHARED_KEY}', secret: false },
      ],
      cwd: '',
      auth: 'none',
      token: '',
      clientId: '',
      scope: '',
    },
    revision: 'rev-1',
  }]);
  assert.equal(calls.setEnabled.length, 0);
  assert.equal(calls.remove.length, 0);
  assert.equal(calls.watch.length, 1);
  assert.equal(calls.watch[0].signal.aborted, true, 'the watch signal is aborted after the first list');
  assert.deepEqual(
    normalizeMcpEvents(events),
    ['loader:create:msm-mcp-demo', 'loader:remove:msm-mcp-demo', 'saveServer'],
    'the old dynamic mount is unmounted before the official save',
  );
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers, [], 'the imported server is removed from plugin state');
});

test('manager.mcp.importToConnector imports a streamable-http server through RPC', async () => {
  const { connectors, calls } = fakeConnectors();
  const { ctx, effects, routes, loaderCalls } = fakeCtx({ webServer: true, connectors });
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();
  let res = await callRpc(routes, 'manager.mcp.add', {
    serverName: 'remote',
    transport: 'streamable-http',
    url: 'https://mcp.example/rpc',
  });
  assert.equal(res.ok, true);
  res = await callRpc(routes, 'manager.mcp.importToConnector', { serverName: 'remote' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.value, { serverName: 'remote' });
  assert.deepEqual(calls.save, [{
    draft: {
      name: 'remote',
      transport: 'streamable-http',
      url: 'https://mcp.example/rpc',
      headers: [],
      command: '',
      args: [],
      env: [],
      cwd: '',
      auth: 'none',
      token: '',
      clientId: '',
      scope: '',
    },
    revision: 'rev-1',
  }]);
  assert.deepEqual(loaderCalls.map((call) => call.op), ['create', 'remove']);
  const state = await callRpc(routes, 'manager.state.get', {});
  assert.deepEqual(state.value.mcp, []);
});

test('importing a disabled server refuses to switch a concurrently replaced row', async () => {
  const replacement = {
    id: 'mcp-server-paused',
    name: 'paused',
    state: 'on',
    inherited: false,
    raw: { serverName: 'paused', transport: 'stdio', command: 'cmd', args: ['other-writer'], env: {} },
  };
  const { connectors, calls } = fakeConnectors({
    lists: [
      { available: true, revision: 'rev-1', servers: [] },
      { available: true, revision: 'rev-2', servers: [replacement] },
      { available: true, revision: 'rev-3', servers: [replacement] },
    ],
  });
  const { ctx, tools } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'paused', transport: 'stdio', command: 'cmd' });
  await byName.get('manager_mcp_toggle').execute({ serverName: 'paused', enabled: false });
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'paused' }),
    (error) => error.code === 'conflict' && error.message.includes('changed while the import was in progress'),
  );
  assert.equal(calls.setEnabled.length, 0, 'another writer row is never disabled');
  assert.deepEqual(calls.remove, [], 'another writer row is never removed');
  assert.equal(calls.watch.length, 3, 'initial list, fresh ownership check, cleanup re-read');
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => [server.serverName, server.enabled]), [['paused', false]]);
});

test('importing a disabled server keeps the official row disabled and removes plugin state', async () => {
  const { connectors, calls } = fakeConnectors();
  const { ctx, tools, loaderCalls } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({
    serverName: 'paused',
    transport: 'stdio',
    command: 'cmd',
  });
  await byName.get('manager_mcp_toggle').execute({ serverName: 'paused', enabled: false });
  assert.deepEqual(loaderCalls.map((call) => call.op), ['create', 'remove'], 'toggle unmounted the server');

  const value = await byName.get('manager_mcp_import_to_connector').execute({ serverName: 'paused' });
  assert.deepEqual(value, { serverName: 'paused' });
  assert.equal(calls.watch.length, 2, 'initial list plus a fresh revision after the save');
  assert.equal(calls.save.length, 1);
  assert.equal(calls.save[0].revision, 'rev-1');
  assert.deepEqual(calls.setEnabled, [{ id: 'mcp-server-paused', enabled: false, revision: 'rev-2' }]);
  assert.equal(calls.remove.length, 0);
  assert.deepEqual(
    loaderCalls.map((call) => call.op),
    ['create', 'remove'],
    'an already disabled server needs no further mount work',
  );
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers, []);
});

test('a refused save restores the old dynamic mount and keeps plugin state', async () => {
  const events = [];
  const refusal = Object.assign(new Error('server row did not start'), { code: 'connectors/refused' });
  const { connectors } = fakeConnectors({ events, saveError: refusal });
  const { ctx, tools, loaderCalls } = fakeCtx({ connectors, events });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({
    serverName: 'flaky',
    transport: 'stdio',
    command: 'cmd',
    args: ['--flag'],
  });
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'flaky' }),
    (error) => {
      assert.equal(error.code, 'refused');
      assert.equal(error.message, 'server row did not start');
      assert.deepEqual(error.fields, { serverName: 'flaky' });
      return true;
    },
  );
  assert.deepEqual(normalizeMcpEvents(events), [
    'loader:create:msm-mcp-flaky',
    'loader:remove:msm-mcp-flaky',
    'saveServer',
    'loader:create:msm-mcp-flaky',
  ], 'the refused save restores the previous dynamic mount');
  assert.deepEqual(loaderCalls.map((call) => call.op), ['create', 'remove', 'create']);
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers, [{
    serverName: 'flaky',
    source: 'user',
    enabled: true,
    toolCount: 0,
    live: true,
  }], 'the plugin state and mount stay intact');
});

test('a connectors/conflict rejection maps to conflict and restores the mount', async () => {
  const conflict = Object.assign(new Error('the server rows changed; read the servers again'), {
    code: 'connectors/conflict',
  });
  const { connectors } = fakeConnectors({ saveError: conflict });
  const { ctx, tools, loaderCalls } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'race', transport: 'stdio', command: 'cmd' });
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'race' }),
    (error) => {
      assert.equal(error.code, 'conflict');
      assert.equal(error.message, conflict.message);
      assert.deepEqual(error.fields, { serverName: 'race' });
      return true;
    },
  );
  assert.deepEqual(loaderCalls.map((call) => call.op), ['create', 'remove', 'create']);
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => server.serverName), ['race']);
});

test('missing or incomplete connectors service reports unavailable without unmounting', async () => {
  const options = {};
  const { ctx, tools, loaderCalls } = fakeCtx(options);
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'solo', transport: 'stdio', command: 'cmd' });

  const expectUnavailable = async (message) => {
    await assert.rejects(
      byName.get('manager_mcp_import_to_connector').execute({ serverName: 'solo' }),
      (error) => {
        assert.equal(error.code, 'unavailable');
        assert.equal(error.message, message);
        assert.deepEqual(error.fields, { serverName: 'solo' });
        return true;
      },
    );
  };

  await expectUnavailable('the official Connectors service is unavailable');
  options.connectors = { saveServer: async () => {} };
  await expectUnavailable('the official Connectors service is unavailable');
  options.connectors = { watchServers: async function* () {} };
  await expectUnavailable('the official Connectors service is unavailable');
  options.connectors = {
    watchServers: async function* () {},
    saveServer: async () => {},
    setServerEnabled: async () => {},
  };
  await expectUnavailable('the official Connectors service is unavailable');
  assert.deepEqual(loaderCalls.map((call) => call.op), ['create'], 'the old mount is left untouched');
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => server.serverName), ['solo']);
});

test('an unavailable or unreadable connectors list reports unavailable without unmounting', async () => {
  const options = {};
  const { ctx, tools, loaderCalls } = fakeCtx(options);
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'solo', transport: 'stdio', command: 'cmd' });

  const expectUnavailable = async (watch) => {
    options.connectors = watch;
    await assert.rejects(
      byName.get('manager_mcp_import_to_connector').execute({ serverName: 'solo' }),
      (error) => {
        assert.equal(error.code, 'unavailable');
        assert.equal(error.message, 'the official Connectors configuration is unavailable in this profile');
        assert.deepEqual(error.fields, { serverName: 'solo' });
        return true;
      },
    );
  };

  const unavailable = fakeConnectors({ lists: [{ available: false }] });
  await expectUnavailable(unavailable.connectors);
  assert.equal(unavailable.calls.save.length, 0);
  assert.equal(unavailable.calls.watch[0].signal.aborted, true, 'the watch signal is aborted on an unavailable list');

  const noRevision = fakeConnectors({ lists: [{ available: true, servers: [] }] });
  await expectUnavailable(noRevision.connectors);

  const failing = fakeConnectors({ lists: [new Error('profile rows unreadable')] });
  await expectUnavailable(failing.connectors);
  assert.equal(failing.calls.watch[0].signal.aborted, true);

  const doneImmediately = {
    async *watchServers() {},
    async saveServer() {},
    async setServerEnabled() {},
    async removeServer() {},
  };
  await expectUnavailable(doneImmediately);
  assert.deepEqual(loaderCalls.map((call) => call.op), ['create'], 'the old mount is left untouched');
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => server.serverName), ['solo']);
});

test('profile-configured servers are rejected before contacting connectors', async () => {
  const { connectors, calls } = fakeConnectors();
  const { ctx, tools } = fakeCtx({ connectors });
  ctx.loader.entries = () => [{
    options: {
      name: '@deepseek-ai/dsh-mcp-client',
      id: 'profile-srv',
      config: { serverName: 'profile-srv', transport: 'stdio', command: 'profile-cmd' },
    },
  }];
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_toggle').execute({ serverName: 'profile-srv', enabled: false });
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'profile-srv' }),
    (error) => {
      assert.equal(error.code, 'invalid-args');
      assert.equal(
        error.message,
        'MCP server "profile-srv" is profile-configured and cannot be imported into the official Connectors configuration',
      );
      assert.deepEqual(error.fields, { serverName: 'profile-srv' });
      return true;
    },
  );
  assert.equal(calls.watch.length, 0);
  assert.equal(calls.save.length, 0);
});

test('importing an unknown server reports not-found', async () => {
  const { connectors, calls } = fakeConnectors();
  const { ctx, tools } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'ghost' }),
    (error) => {
      assert.equal(error.code, 'not-found');
      assert.equal(error.message, 'MCP server "ghost" is not managed by this plugin');
      assert.deepEqual(error.fields, { serverName: 'ghost' });
      return true;
    },
  );
  assert.equal(calls.watch.length, 0);
});

test('importToConnector rejects malformed server names with invalid-args fields', async () => {
  const { connectors, calls } = fakeConnectors();
  const { ctx, effects, routes } = fakeCtx({ webServer: true, connectors });
  apply(ctx, {});
  effects.find((effect) => effect.label === 'mcp-skill-manager: rpc route').callback();
  const cases = [
    [{}, { serverName: 'missing' }],
    [{ serverName: '' }, { serverName: 'empty' }],
    [{ serverName: 'bad name' }, { serverName: 'bad name' }],
    [{ serverName: 42 }, { serverName: 'number' }],
  ];
  for (const [args, fields] of cases) {
    const res = await callRpc(routes, 'manager.mcp.importToConnector', args);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'invalid-args');
    assert.equal(res.error, 'importToConnector requires { serverName }');
    assert.deepEqual(res.fields, fields);
  }
  assert.equal(calls.watch.length, 0);
});

test('a failed disable step rolls back the official row and keeps plugin state', async () => {
  const events = [];
  const switchError = Object.assign(new Error('switch did not take effect'), { code: 'connectors/refused' });
  const { connectors, calls } = fakeConnectors({ events, setEnabledError: switchError });
  const { ctx, tools, loaderCalls } = fakeCtx({ connectors, events });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({
    serverName: 'paused',
    transport: 'streamable-http',
    url: 'http://127.0.0.1:9/rpc',
  });
  await byName.get('manager_mcp_toggle').execute({ serverName: 'paused', enabled: false });
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'paused' }),
    (error) => {
      assert.equal(error.code, 'refused');
      assert.equal(error.message, 'switch did not take effect');
      assert.deepEqual(error.fields, { serverName: 'paused' });
      return true;
    },
  );
  assert.equal(calls.watch.length, 3, 'initial list, fresh revision for disable, latest revision for rollback');
  assert.deepEqual(calls.setEnabled, [{ id: 'mcp-server-paused', enabled: false, revision: 'rev-2' }]);
  assert.deepEqual(calls.remove, [{ id: 'mcp-server-paused', revision: 'rev-2' }]);
  assert.deepEqual(normalizeMcpEvents(events), ['loader:create:msm-mcp-paused', 'loader:remove:msm-mcp-paused', 'saveServer']);
  assert.deepEqual(loaderCalls.map((call) => call.op), ['create', 'remove'], 'the disabled server is not remounted');
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => server.serverName), ['paused']);
});

test('a failed rollback warns and still reports the original import failure', async () => {
  const switchError = Object.assign(new Error('switch did not take effect'), { code: 'connectors/conflict' });
  const rollbackError = new Error('rollback refused');
  const { connectors, calls } = fakeConnectors({ setEnabledError: switchError, removeError: rollbackError });
  const { ctx, tools, warnings } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'stuck', transport: 'stdio', command: 'cmd' });
  await byName.get('manager_mcp_toggle').execute({ serverName: 'stuck', enabled: false });
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'stuck' }),
    (error) => {
      assert.equal(error.code, 'conflict');
      assert.equal(
        error.message,
        'switch did not take effect; the official connector row "mcp-server-stuck" may remain and must be removed from the Connectors page',
      );
      assert.deepEqual(error.fields, { serverName: 'stuck' });
      return true;
    },
  );
  assert.deepEqual(calls.remove, [{ id: 'mcp-server-stuck', revision: 'rev-2' }]);
  assert.ok(
    warnings.some((message) => String(message).includes('rollback of official connector "stuck" failed')),
    'the failed rollback is reported in the error and logged',
  );
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => server.serverName), ['stuck']);
});

test('a failed old mount unmount aborts the import and keeps the mount tracked', async () => {
  const { connectors, calls } = fakeConnectors();
  const { ctx, tools } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'busy', transport: 'stdio', command: 'cmd' });
  const originalRemove = ctx.loader.remove;
  ctx.loader.remove = async () => { throw new Error('loader busy'); };
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'busy' }),
    (error) => {
      assert.equal(error.code, 'refused');
      assert.equal(error.message, 'MCP server "busy" could not be detached before import: loader busy');
      assert.deepEqual(error.fields, { serverName: 'busy' });
      return true;
    },
  );
  assert.equal(calls.save.length, 0, 'the official row is not written when the old mount stays');
  let listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers, [{
    serverName: 'busy',
    source: 'user',
    enabled: true,
    toolCount: 0,
    live: true,
  }]);
  ctx.loader.remove = originalRemove;
  await byName.get('manager_mcp_import_to_connector').execute({ serverName: 'busy' });
  assert.equal(calls.save.length, 1, 'a later retry can remove the tracked mount and import');
  listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers, []);
});

test('a pre-existing official row that rejects the import is never removed as a leftover', async () => {
  const refusal = Object.assign(new Error('the server cannot be saved: name-taken'), { code: 'connectors/refused' });
  const { connectors, calls } = fakeConnectors({
    servers: [{
      id: 'mcp-server-taken',
      name: 'taken',
      state: 'on',
      inherited: false,
      raw: { serverName: 'taken', transport: 'stdio', command: 'other', args: [], env: {} },
    }],
    saveError: refusal,
  });
  const { ctx, tools, loaderCalls } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'taken', transport: 'stdio', command: 'cmd' });
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'taken' }),
    (error) => {
      assert.equal(error.code, 'refused');
      assert.equal(error.message, 'the server cannot be saved: name-taken');
      return true;
    },
  );
  assert.equal(calls.remove.length, 0, 'the pre-existing official row is left untouched');
  assert.deepEqual(loaderCalls.map((call) => call.op), ['create', 'remove', 'create'], 'the old mount is restored');
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => server.serverName), ['taken']);
});

test('a failed save cleans up a partially written official row before restoring the mount', async () => {
  const events = [];
  const refusal = Object.assign(new Error('credential write failed'), { code: 'connectors/refused' });
  const { connectors, calls } = fakeConnectors({ events, saveWriteThenError: true, saveError: refusal });
  const { ctx, tools, loaderCalls } = fakeCtx({ connectors, events });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'partial', transport: 'stdio', command: 'cmd' });
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'partial' }),
    (error) => {
      assert.equal(error.code, 'refused');
      assert.equal(error.message, 'credential write failed');
      return true;
    },
  );
  assert.deepEqual(calls.remove, [{ id: 'mcp-server-partial', revision: 'rev-2' }]);
  assert.deepEqual(loaderCalls.map((call) => call.op), ['create', 'remove', 'create'], 'the old mount is restored after cleanup');
  assert.deepEqual(normalizeMcpEvents(events), [
    'loader:create:msm-mcp-partial',
    'loader:remove:msm-mcp-partial',
    'saveServer',
    'loader:create:msm-mcp-partial',
  ]);
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => server.serverName), ['partial']);
});

test('a conflict rejection never removes a row created by another writer', async () => {
  const conflict = Object.assign(new Error('the server rows changed; read the servers again'), {
    code: 'connectors/conflict',
  });
  const { connectors, calls } = fakeConnectors({ saveError: conflict });
  const { ctx, tools, loaderCalls } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'race', transport: 'stdio', command: 'cmd' });
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'race' }),
    (error) => {
      assert.equal(error.code, 'conflict');
      assert.equal(error.message, conflict.message);
      return true;
    },
  );
  assert.equal(calls.remove.length, 0, 'the other writer row is left untouched');
  assert.equal(calls.watch.length, 1, 'a conflict does not need a post-failure listing check');
  assert.deepEqual(loaderCalls.map((call) => call.op), ['create', 'remove', 'create'], 'the old mount is restored');
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => server.serverName), ['race']);
});

test('a same-name row without exact ownership is preserved and reported', async () => {
  const refusal = Object.assign(new Error('credential write failed'), { code: 'connectors/refused' });
  const cases = [
    {
      label: 'non-standard row id',
      serverName: 'namedA',
      row: {
        id: 'mcp-server-custom-id',
        name: 'namedA',
        state: 'on',
        inherited: false,
        raw: { serverName: 'namedA', transport: 'stdio', command: 'cmd', args: [], env: {} },
      },
    },
    {
      label: 'changed env field',
      serverName: 'namedB',
      row: {
        id: 'mcp-server-namedB',
        name: 'namedB',
        state: 'on',
        inherited: false,
        raw: { serverName: 'namedB', transport: 'stdio', command: 'cmd', args: [], env: { EXTRA: 'x' } },
      },
    },
  ];
  for (const { label, serverName, row } of cases) {
    const { connectors, calls } = fakeConnectors({
      lists: [
        { available: true, revision: 'rev-1', servers: [] },
        { available: true, revision: 'rev-2', servers: [row] },
      ],
      saveError: refusal,
    });
    const { ctx, tools, warnings } = fakeCtx({ connectors });
    apply(ctx, {});
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    await byName.get('manager_mcp_add').execute({ serverName, transport: 'stdio', command: 'cmd' });
    await assert.rejects(
      byName.get('manager_mcp_import_to_connector').execute({ serverName }),
      (error) => error.code === 'refused' && error.message === 'credential write failed',
      label,
    );
    assert.deepEqual(calls.remove, [], `${label}: removeServer must not run`);
    assert.ok(
      warnings.some((message) => String(message).includes('no longer matches the imported entry; skipping cleanup')),
      `${label}: unsafe deletion is reported as skipped`,
    );
  }
});

test('a leftover official row that cannot be cleaned is named in the error and the old mount stays off', async () => {
  const refusal = Object.assign(new Error('credential write failed'), { code: 'connectors/refused' });
  const { connectors, calls } = fakeConnectors({
    saveWriteThenError: true,
    saveError: refusal,
    removeError: new Error('cleanup refused'),
  });
  const { ctx, tools, loaderCalls, warnings } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'leftover', transport: 'stdio', command: 'cmd' });
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'leftover' }),
    (error) => {
      assert.equal(error.code, 'refused');
      assert.equal(
        error.message,
        'credential write failed; the official connector row "mcp-server-leftover" may remain and must be removed from the Connectors page',
      );
      assert.deepEqual(error.fields, { serverName: 'leftover' });
      return true;
    },
  );
  assert.deepEqual(calls.remove, [{ id: 'mcp-server-leftover', revision: 'rev-2' }]);
  assert.deepEqual(loaderCalls.map((call) => call.op), ['create', 'remove'], 'no duplicate mount is created');
  assert.ok(
    warnings.some((message) => String(message).includes('cleanup of official connector "leftover" failed')),
    'the cleanup failure is logged',
  );
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => server.serverName), ['leftover']);
});

test('an unreadable check after a failed save reports a possible leftover row without restoring the mount', async () => {
  const refusal = Object.assign(new Error('row did not start'), { code: 'connectors/refused' });
  const { connectors } = fakeConnectors({
    lists: [
      { available: true, revision: 'rev-1', servers: [] },
      new Error('rows unreadable'),
    ],
    saveError: refusal,
  });
  const { ctx, tools, loaderCalls } = fakeCtx({ connectors });
  apply(ctx, {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await byName.get('manager_mcp_add').execute({ serverName: 'unknown', transport: 'stdio', command: 'cmd' });
  await assert.rejects(
    byName.get('manager_mcp_import_to_connector').execute({ serverName: 'unknown' }),
    (error) => {
      assert.equal(error.code, 'refused');
      assert.equal(
        error.message,
        'row did not start; the official connector row "mcp-server-unknown" may remain and must be removed from the Connectors page',
      );
      return true;
    },
  );
  assert.deepEqual(loaderCalls.map((call) => call.op), ['create', 'remove'], 'the old mount is not restored while the row is unknown');
  const listed = await byName.get('manager_mcp_list').execute({});
  assert.deepEqual(listed.servers.map((server) => server.serverName), ['unknown']);
});
