/**
 * Real DSH 0.4 workspace-registry probe: a v3 Workspace carries no `path`;
 * its default environment's main directory is the only directory lookup.
 * Mounts the manager plugin over the real registry and checks active and idle
 * workspaces plus missing-environment handling.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { apply as applyManager } from '../lib/index.js';

const DSH_PKG_ROOT = process.env.DSH_PKG_ROOT ?? (existsSync('/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai') ? '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai' : '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');
const workspaceManifestPath = join(DSH_PKG_ROOT, 'dsh-workspace/package.json');
const workspaceVersion = JSON.parse(readFileSync(workspaceManifestPath, 'utf8')).version;
const [workspaceMajor, workspaceMinor] = String(workspaceVersion).split('.').map(Number);
if (!Number.isInteger(workspaceMajor) || !Number.isInteger(workspaceMinor)) {
  throw new Error(`unrecognized DSH workspace version ${JSON.stringify(workspaceVersion)} at ${workspaceManifestPath}`);
}
const legacyRegistry = workspaceMajor === 0 && workspaceMinor < 4;
const skip = legacyRegistry ? `DSH ${workspaceVersion} has no v3 workspace registry` : false;

let dsh;
if (!legacyRegistry) {
  dsh = {
    cordis: await import(pathToFileURL(join(DSH_PKG_ROOT, 'cordis/lib/index.js'))),
    storage: await import(pathToFileURL(join(DSH_PKG_ROOT, 'dsh-storage/lib/index.js'))),
    storageDomain: await import(pathToFileURL(join(DSH_PKG_ROOT, 'dsh-storage-domain/lib/index.js'))),
    storageJson: await import(pathToFileURL(join(DSH_PKG_ROOT, 'dsh-storage-json/lib/index.js'))),
    workspace: await import(pathToFileURL(join(DSH_PKG_ROOT, 'dsh-workspace/lib/index.js'))),
  };
}

const skillEntry = (name) => ({
  name,
  description: `desc-${name}`,
  invocation: { modelInvocable: true, userInvocable: true },
});

test('probe: manager_skills_list resolves active and idle v3 workspaces through the real workspace registry', { skip }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'msm-probe-ws-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(home, 'dsh-home');
  const warnings = [];
  const root = new dsh.cordis.Context();
  try {
    root.provide('sessionPersistence', { list: async () => [] });
    root.provide('sessions', { list: () => [] });
    root.logger = { warn(message) { warnings.push(message); }, error() {}, info() {} };
    await root.plugin(dsh.storage.Storage);
    await root.plugin(dsh.storageJson, { root: join(home, 'storage') });
    await root.plugin(dsh.storageDomain, { backend: 'json' });
    await root.plugin(dsh.workspace.WorkspaceRegistry);

    const activeDir = join(home, 'active');
    const idleDir = join(home, 'idle');
    await mkdir(activeDir, { recursive: true });
    await mkdir(idleDir, { recursive: true });
    const activeWs = await root.workspaceRegistry.create(activeDir, 'Active');
    const idleWs = await root.workspaceRegistry.create(idleDir, 'Idle');
    const registry = root.workspaceRegistry;
    assert.equal('path' in activeWs, false, 'v3 Workspace exposes no path property');
    assert.equal('path' in idleWs, false, 'v3 Workspace exposes no path property');
    const activeCwd = registry.environments.mainDirectory(activeWs.defaultEnvironmentId);
    const idleCwd = registry.environments.mainDirectory(idleWs.defaultEnvironmentId);
    assert.equal(activeCwd, await realpath(activeDir));
    assert.equal(idleCwd, await realpath(idleDir));
    const missingId = '00000000-0000-4000-8000-000000000000';
    assert.equal(registry.environments.get(missingId), undefined);
    assert.throws(() => registry.environments.mainDirectory(missingId), (error) => error?.code === 'ENVIRONMENT_UNKNOWN');

    const originalList = registry.list.bind(registry);
    registry.list = () => [...originalList(), { id: 'ws-missing-env', defaultEnvironmentId: missingId }];

    const tools = [];
    const cwdCalls = [];
    root.tools = {
      register(definition) { tools.push(definition); return () => {}; },
      getAll() { return []; },
      restrict() { return () => {}; },
    };
    const agentSkills = {
      registerProvider() { return () => {}; },
      async list() { return [skillEntry('active-skill')]; },
      async get() { return undefined; },
    };
    const agent = {
      id: 'probe-agent',
      ctx: { get: (key) => (key === 'skills' ? agentSkills : undefined) },
      session: { header: { cwd: activeCwd } },
    };
    root.agents = { list: () => [agent] };
    root.skills = {
      registerProvider() { return () => {}; },
      async list(options) {
        cwdCalls.push(options?.cwd);
        if (options?.cwd === idleCwd) return [skillEntry('idle-skill'), skillEntry('active-skill')];
        return [];
      },
      async get() { return undefined; },
    };
    root.loader = { entries: () => [], create: async () => {}, remove: async () => {} };

    applyManager(root, {});
    const tool = tools.find((entry) => entry.name === 'manager_skills_list');
    assert.ok(tool, 'manager_skills_list registered');
    const out = await tool.execute({});
    assert.deepEqual(out.skills.map((skill) => skill.name).sort(), ['active-skill', 'idle-skill']);
    assert.deepEqual(cwdCalls, [idleCwd], 'the active workspace is covered by its live agent and the broken environment is skipped');
    assert.ok(
      warnings.some((message) => String(message).includes('ws-missing-env') && String(message).includes(missingId)),
      'the missing environment is reported without failing the rest of the catalog',
    );
  } finally {
    await root.fiber.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
