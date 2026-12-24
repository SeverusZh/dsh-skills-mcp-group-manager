/**
 * Cordis Plugin probe: mounts the manager plugin on a REAL cordis context
 * with the REAL dsh-skill registry and filesystem providers, replicating the
 * deployment's layer split:
 *
 *   - global layer: a bundled-only filesystem provider (mirrors the
 *     aegis-method-pack extension, includeDefaultRoots: false)
 *   - agent scope: a user-dsh filesystem provider (mirrors the agent-preset
 *     `skill-filesystem` row, includeDefaultRoots: true)
 *
 * The probe asserts the pre-fix failure mode (the unscoped host view does
 * NOT see agent-plane skills) and the fixed behavior (manager_skills_list
 * merges each live agent's view, so user-dsh skills appear).
 *
 * Requires the dsh packages; the test is skipped when they are not
 * installed (e.g. plain `npm test` on CI without a dsh deployment).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { apply as applyManager } from '../lib/index.js';

/** Root of the dsh scoped packages; override with DSH_PKG_ROOT for other installs. */
const DSH_PKG_ROOT = process.env.DSH_PKG_ROOT ?? (existsSync('/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai') ? '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai' : '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');

let dsh;
try {
  dsh = {
    cordis: await import(pathToFileURL(join(DSH_PKG_ROOT, 'cordis/lib/index.js'))),
    skill: await import(pathToFileURL(join(DSH_PKG_ROOT, 'dsh-skill/lib/index.js'))),
    skillFilesystem: await import(pathToFileURL(join(DSH_PKG_ROOT, 'dsh-skill-filesystem/lib/index.js'))),
    scope: await import(pathToFileURL(join(DSH_PKG_ROOT, 'dsh-scope/lib/index.js'))),
  };
} catch {
  dsh = undefined;
}

const skillFile = (name, description) => [
  '---',
  `name: ${name}`,
  `description: "${description}"`,
  '---',
  '',
  `# ${name}`,
  '',
  'Probe body.',
  '',
].join('\n');

function isolateHome(home) {
  const previous = {
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    DSH_AGENTS_HOME: process.env.DSH_AGENTS_HOME,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  };
  process.env.HOME = join(home, 'home');
  process.env.DSH_HOME = join(home, 'dsh-home');
  process.env.DSH_AGENTS_HOME = join(home, 'agents-home');
  process.env.XDG_CACHE_HOME = join(home, 'cache');
  process.env.XDG_CONFIG_HOME = join(home, 'config');
  process.env.XDG_DATA_HOME = join(home, 'data');
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

test('probe: manager_skills_list merges agent-plane (user-dsh) skills on a real cordis context', { skip: dsh === undefined && 'dsh packages not installed' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'msm-probe-'));
  const restoreEnv = isolateHome(home);
  const userSkills = join(home, 'dsh-home', 'skills');
  const bundledDir = join(home, 'bundled');
  await mkdir(join(userSkills, 'probe-user-skill'), { recursive: true });
  await mkdir(join(bundledDir, 'probe-bundled-skill'), { recursive: true });
  await writeFile(join(userSkills, 'probe-user-skill', 'SKILL.md'), skillFile('probe-user-skill', 'user-dsh skill'), 'utf8');
  await writeFile(join(bundledDir, 'probe-bundled-skill', 'SKILL.md'), skillFile('probe-bundled-skill', 'bundled skill'), 'utf8');

  const root = new dsh.cordis.Context();
  try {
    new dsh.skill.SkillRegistry(root);

    // Global layer: bundled-only provider (mirrors aegis-method-pack).
    dsh.skillFilesystem.apply(root, {
      providerName: 'probe-bundled',
      includeDefaultRoots: false,
      bundledSkillDir: bundledDir,
      watch: false,
    });

    // Agent scope: user-dsh provider (mirrors the agent-preset row).
    const agent = { id: 'probe-agent', session: { header: { cwd: home } } };
    const { ctx: agentCtx } = dsh.scope.createScope(root, agent);
    agent.ctx = agentCtx;
    dsh.skillFilesystem.apply(agentCtx, {
      providerName: 'probe-agent-fs',
      dshHome: join(home, 'dsh-home'),
      agentsHome: join(home, 'agents-home'),
      includeDefaultRoots: true,
      watch: false,
    });

    // Host-plane services the manager plugin needs.
    const tools = [];
    root.agents = { list: () => [agent] };
    root.loader = { entries: () => [] };
    root.tools = {
      register(def) { tools.push(def); return () => {}; },
      getAll() { return []; },
      restrict() { return () => {}; },
    };

    applyManager(root, {});

    // Pre-fix failure mode: the unscoped host view only sees the global
    // layer — the user-dsh skill must NOT be there.
    const hostView = await root.skills.list();
    const hostNames = hostView.map((skill) => skill.name);
    assert.ok(hostNames.includes('probe-bundled-skill'), 'host view sees the bundled skill');
    assert.ok(!hostNames.includes('probe-user-skill'), 'host view must NOT see agent-plane skills (pre-fix failure mode)');

    // Fixed behavior: manager_skills_list merges the agent view.
    const tool = tools.find((entry) => entry.name === 'manager_skills_list');
    assert.ok(tool, 'manager_skills_list registered');
    const out = await tool.execute({});
    const names = out.skills.map((skill) => skill.name);
    assert.ok(names.includes('probe-user-skill'), 'manager must list the agent-plane (user-dsh) skill');
    assert.ok(names.includes('probe-bundled-skill'), 'manager must still list global-layer skills');
    assert.deepEqual(names, [...names].sort(), 'output sorted by name');
  } finally {
    await root.fiber.dispose();
    restoreEnv();
    await rm(home, { recursive: true, force: true });
  }
});

test('probe: idle workspace reads preset-scoped project skills without a live agent', { skip: dsh === undefined && 'dsh packages not installed' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'msm-probe-preset-'));
  const restoreEnv = isolateHome(home);
  const idleDir = join(home, 'workspace-idle');
  await mkdir(join(idleDir, '.dsh/skills/idle-only'), { recursive: true });
  await writeFile(join(idleDir, '.dsh/skills/idle-only/SKILL.md'), skillFile('idle-only', 'idle project skill'), 'utf8');

  const root = new dsh.cordis.Context();
  try {
    new dsh.skill.SkillRegistry(root);
    const presetKey = {};
    const { ctx: presetCtx } = dsh.scope.createScope(root, presetKey);
    dsh.skillFilesystem.apply(presetCtx, {
      providerName: 'probe-preset-fs',
      dshHome: join(home, 'dsh-home'),
      agentsHome: join(home, 'agents-home'),
      includeDefaultRoots: true,
      watch: false,
    });
    let disposeCount = 0;
    root.provide('agentPresets', {
      async acquireScope() {
        return {
          key: presetKey,
          [Symbol.asyncDispose]: async () => { disposeCount += 1; },
        };
      },
    });
    root.provide('workspaceRegistry', {
      list: () => [{ id: 'idle-ws', defaultEnvironmentId: 'idle-env' }],
      environments: { mainDirectory: (id) => { assert.equal(id, 'idle-env'); return idleDir; } },
    });
    const tools = [];
    root.agents = { list: () => [] };
    root.loader = { entries: () => [] };
    root.tools = {
      register(def) { tools.push(def); return () => {}; },
      getAll() { return []; },
      restrict() { return () => {}; },
    };

    const globalNames = (await root.skills.list({ cwd: idleDir })).map((skill) => skill.name);
    assert.ok(!globalNames.includes('idle-only'), 'unscoped global view cannot see the preset-only project skill');

    applyManager(root, {});
    const tool = tools.find((entry) => entry.name === 'manager_skills_list');
    const out = await tool.execute({});
    assert.ok(out.skills.some((skill) => skill.name === 'idle-only'), 'idle workspace skill is visible through the preset scope');
    assert.equal(disposeCount, 1, 'the preset scope lease is disposed');
  } finally {
    await root.fiber.dispose();
    restoreEnv();
    await rm(home, { recursive: true, force: true });
  }
});
