/**
 * Cordis plugin load probe: mounts the manager through root.plugin() on a
 * REAL cordis context with every required host service except
 * workspaceRegistry, replicating a composition that omits dsh-workspace.
 *
 * Contract under test: workspaceRegistry is an optional lookup
 * (ctx.get('workspaceRegistry')), not a required injection. A required entry
 * would leave the fiber pending with no error and no tools registered.
 *
 * Requires the dsh packages; the test is skipped when they are not installed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as manager from '../lib/index.js';

/** Root of the dsh scoped packages; override with DSH_PKG_ROOT for other installs. */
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

const MANAGER_TOOL_NAMES = [
  'manager_groups_list',
  'manager_groups_create',
  'manager_groups_delete',
  'manager_groups_rename',
  'manager_groups_set_enabled',
  'manager_groups_add_skill',
  'manager_groups_remove_skill',
  'manager_skills_list',
  'manager_session_get',
  'manager_session_set',
  'manager_mcp_list',
  'manager_mcp_toggle',
  'manager_mcp_add',
  'manager_mcp_remove',
  'manager_mcp_import_to_connector',
];

test('probe: plugin loads on a real cordis context without workspaceRegistry', { skip: dsh === undefined && 'dsh packages not installed' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'msm-probe-load-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const root = new dsh.cordis.Context();
  try {
    new dsh.skill.SkillRegistry(root);
    const tools = [];
    root.provide('tools', {
      register(def) { tools.push(def); return () => {}; },
      getAll() { return []; },
      restrict() { return () => {}; },
    });
    root.provide('agents', { list() { return []; } });
    root.provide('loader', { entries() { return []; }, create: async () => {}, remove: async () => {} });
    assert.equal(root.get('workspaceRegistry'), undefined, 'the composition provides no workspace registry');

    const fiber = root.plugin({ name: manager.name, inject: manager.inject, apply: manager.apply });
    await fiber;
    assert.equal(fiber.state, 2, 'the plugin fiber activates instead of staying pending');
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [...MANAGER_TOOL_NAMES].sort(),
      'all manager tools register without a workspace registry',
    );
  } finally {
    await root.fiber.dispose();
    process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
