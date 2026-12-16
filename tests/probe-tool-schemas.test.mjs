/**
 * Tool-schema probe: every manager_* tool registered by the host half must
 * pass the REAL @deepseek-ai/dsh-tools JSON-schema validator
 * (assertSupportedJsonSchema) for both its parameter and output schema.
 *
 * The plugin is mounted on a real cordis context, following the shape of
 * tests/probe-real-tools-registry.test.mjs, then the captured registrations
 * are validated one by one. A malformed schema fails here instead of at the
 * real registry boundary.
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
    tools: await import(pathToFileURL(join(DSH_PKG_ROOT, 'dsh-tools/lib/index.js'))),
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

test('probe: every manager_* tool schema passes the real DSH JSON-schema validator', { skip: dsh === undefined && 'dsh packages not installed' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'msm-probe-schema-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const root = new dsh.cordis.Context();
  try {
    new dsh.skill.SkillRegistry(root);
    const registered = [];
    root.provide('tools', {
      register(def) { registered.push(def); return () => {}; },
      getAll() { return []; },
      restrict() { return () => {}; },
    });
    root.provide('agents', { list() { return []; } });
    root.provide('loader', { entries() { return []; }, create: async () => {}, remove: async () => {} });

    const fiber = root.plugin({ name: manager.name, inject: manager.inject, apply: manager.apply });
    await fiber;
    assert.equal(fiber.state, 2, 'the plugin fiber activates');

    const byName = new Map(registered.map((tool) => [tool.name, tool]));
    assert.deepEqual(
      [...byName.keys()].sort(),
      [...MANAGER_TOOL_NAMES].sort(),
      'every manager_* tool is registered',
    );

    for (const name of MANAGER_TOOL_NAMES) {
      const tool = byName.get(name);
      assert.doesNotThrow(
        () => dsh.tools.assertSupportedJsonSchema(tool.parameters),
        `${name}.parameters must pass assertSupportedJsonSchema`,
      );
      assert.ok(tool.output?.schema, `${name} declares an output schema`);
      assert.doesNotThrow(
        () => dsh.tools.assertSupportedJsonSchema(tool.output.schema),
        `${name}.output must pass assertSupportedJsonSchema`,
      );
    }
  } finally {
    await root.fiber.dispose();
    process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
