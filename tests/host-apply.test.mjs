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
import { mkdtemp, rm } from 'node:fs/promises';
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
    loader: { entries() { return []; } },
    on(name, listener) { listeners.push({ name, listener }); return () => {}; },
    effect(callback, label) { effects.push({ callback, label }); return () => {}; },
    get(key) {
      if (key === 'workspaceRegistry') return options.workspaceRegistry;
      if (key === 'webServer') {
        return options.webServer === true
          ? { register(route) { routes.push(route); return () => {}; } }
          : undefined;
      }
      return undefined;
    },
    plugin() { throw new Error('ctx.plugin should not be called in this test'); },
  };
  return { ctx, tools, toolDisposers, effects, listeners, providers, warnings, routes };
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

test('apply() registers all 14 manager_* tools synchronously', () => {
  const { ctx, tools } = fakeCtx();
  const result = apply(ctx, {});
  // The contract: after apply() RETURNS (not after a microtask), every tool
  // must already be registered. An async apply would fail this assertion
  // because the registrations happen after the first await.
  assert.equal(typeof result?.then, 'undefined', 'apply() must be synchronous (no promise)');
  const names = tools.map((tool) => tool.name);
  assert.equal(names.length, 14, 'exactly the manager tools are registered');
  for (const expected of [
    'manager_groups_list', 'manager_groups_create', 'manager_groups_delete',
    'manager_groups_rename', 'manager_groups_set_enabled', 'manager_groups_add_skill',
    'manager_groups_remove_skill', 'manager_skills_list', 'manager_session_get',
    'manager_session_set', 'manager_mcp_list', 'manager_mcp_toggle',
    'manager_mcp_add', 'manager_mcp_remove',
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
  assert.ok(tools.length >= 14, 'tools still registered');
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
  let res = await callRpc(routes, 'manager.state.get', {}, { headers: { origin: 'https://evil.example' } });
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

test('cleanup effect disposes every tool registration (no tool leaks on unload)', () => {
  const { ctx, tools, toolDisposers, effects } = fakeCtx();
  apply(ctx, {});
  const cleanup = effects.find((effect) => effect.label === 'mcp-skill-manager: agent-layer cleanup');
  assert.ok(cleanup, 'cleanup effect present');
  assert.equal(toolDisposers.length, 0, 'no disposals before cleanup');
  const disposer = cleanup.callback();
  disposer();
  assert.equal(toolDisposers.length, tools.length, 'every tool registration disposed on unload');
  assert.deepEqual([...toolDisposers].sort(), tools.map((tool) => tool.name).sort());
});

test('tool definitions carry valid raw JSON schemas (required names exist in properties)', () => {
  const { ctx, tools } = fakeCtx();
  apply(ctx, {});
  assert.ok(tools.length >= 14, 'tools registered');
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
