import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { apply } from '../lib/index.js';
import { createFakeEditor, rowsFromEditor } from './helpers/fake-editor.mjs';
import { createFakeConnectors } from './helpers/fake-connectors.mjs';
import { createFileEditor } from './helpers/file-editor.mjs';
const TMP = '/var/tmp';
const LOCK_WRITER = new URL('./helpers/lock-writer.mjs', import.meta.url);
let stateHome;
let previousHome;
const homes = [];
const hosts = [];
const clone = (v) => JSON.parse(JSON.stringify(v));
const rowId = (n) => `mcp-server-${n}`;
const stdio = (serverName, x = {}) => ({ serverName, transport: 'stdio', command: x.command ?? 'cmd', args: x.args ?? [], env: x.env ?? {} });
const rawStdio = (n, command = 'cmd', args = [], env = {}) => ({ args: [...args], command, env: Object.fromEntries(Object.entries(env).sort(([a], [b]) => a.localeCompare(b))), serverName: n, transport: 'stdio' });
const fp = (s) => JSON.stringify({ serverName: s.serverName, transport: s.transport, command: s.command ?? null, args: [...(s.args ?? [])], env: Object.entries(s.env ?? {}).sort(([a], [b]) => a.localeCompare(b)), url: s.url ?? null, enabled: s.enabled, addedByUser: s.addedByUser, instanceId: s.instanceId ?? null });
async function waitUntil(fn, label, n = 1000) { for (let i = 0; i < n; i += 1) { if (await fn()) return; await delay(5); } throw new Error(`timeout ${label}`); }
beforeEach(async () => { previousHome = process.env.DSH_HOME; stateHome = await mkdtemp(join(TMP, 'msm-import-tx-')); homes.push(stateHome); process.env.DSH_HOME = stateHome; });
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.dispose().catch(() => {});
  await delay(5);
  for (const dir of homes.splice(0)) await rm(dir, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
});
function hostFor(options = {}) {
  const events = options.events ?? [];
  let connectors = options.connectors; let editor = options.editor; let fake;
  if (connectors === undefined) { fake = createFakeConnectors({ ...options, events }); connectors = fake.connectors; editor = editor ?? fake.editor; }
  else editor = editor ?? connectors.editor ?? createFakeEditor();
  const credentialsCalls = [];
  const credentials = options.credentials ?? { async unset(ref) { credentialsCalls.push(ref); } };
  const tools = new Map(); const effects = []; const warnings = []; const loaderCalls = []; const dynamic = new Map();
  const fiber = () => ({ state: 2, async await() {} });
  const ctx = {
    logger: { warn(m) { warnings.push(String(m)); }, error() {}, info() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => { if (tools.get(d.name) === d) tools.delete(d.name); }), getAll: () => [], restrict: () => () => {} },
    skills: { registerProvider: () => () => {}, list: async () => [], get: async () => undefined }, agents: { list: () => [] },
    loader: {
      entries: () => [...dynamic.values()],
      async create(entry) { loaderCalls.push({ op: 'create', id: entry.id, entry }); events.push(`loader:create:${entry.id}`); dynamic.set(entry.id, { options: entry, fiber: fiber(), disabled: false }); },
      remove(id) { loaderCalls.push({ op: 'remove', id }); events.push(`loader:remove:${id}`); if (!dynamic.has(id)) throw new Error(`missing ${id}`); dynamic.delete(id); },
    },
    on: () => () => {}, effect(cb, label) { effects.push({ cb, label }); return () => {}; },
    get: (key) => (key === 'connectors' ? connectors : key === 'configEditor' ? editor : key === 'credentials' ? credentials : undefined),
    plugin: () => { throw new Error('ctx.plugin unused'); },
  };
  apply(ctx, {});
  const cleanup = effects.find((e) => e.label === 'mcp-skill-manager: agent-layer cleanup');
  let disposed = false;
  const host = {
    editor, connectors, credentialsCalls, loaderCalls, warnings, events, calls: fake?.calls,
    async dispose() { if (!disposed && cleanup) { disposed = true; await cleanup.cb()(); } },
    call(name, args = {}) { const tool = tools.get(name); assert.ok(tool, name); return tool.execute(args); },
  };
  hosts.push(host);
  return host;
}
const diskState = async (home = stateHome) => JSON.parse(await readFile(join(home, 'mcp-skill-manager', 'state.json'), 'utf8'));
async function writeState(home, mcp) { await mkdir(join(home, 'mcp-skill-manager'), { recursive: true }); await writeFile(join(home, 'mcp-skill-manager', 'state.json'), `${JSON.stringify({ groups: [], sessions: {}, mcp }, null, 2)}\n`, 'utf8'); }
async function journal(home = stateHome) { try { return JSON.parse(await readFile(join(home, 'mcp-skill-manager', 'import-journal.json'), 'utf8')).records ?? []; } catch (e) { if (e?.code === 'ENOENT') return []; throw e; } }
async function writeJournal(home, records) { await mkdir(join(home, 'mcp-skill-manager'), { recursive: true }); await writeFile(join(home, 'mcp-skill-manager', 'import-journal.json'), `${JSON.stringify({ version: 1, records }, null, 2)}\n`, 'utf8'); }
async function freshHome(label) { const home = await mkdtemp(join(TMP, `msm-import-tx-${label}-`)); homes.push(home); stateHome = home; process.env.DSH_HOME = home; return home; }
async function addSource(host, target, extra = {}) {
  const descriptor = typeof target === 'string' ? stdio(target, extra) : target;
  await host.call('manager_mcp_add', descriptor);
  await waitUntil(async () => (await host.call('manager_mcp_list')).servers.some((s) => s.serverName === descriptor.serverName && s.live), `${descriptor.serverName} live`);
}
const conflict = (p, code = 'conflict') => assert.rejects(p, (e) => { assert.equal(e.code, code); return true; });
const replaceDuring = async (host, name) => { await host.call('manager_mcp_remove', { serverName: name }); await host.call('manager_mcp_add', stdio(name, { command: 'replacement-cmd' })); };
async function rollbackCase({ serverName, mutate, editorOptions = {}, check }) {
  const home = await freshHome(serverName);
  const editor = createFakeEditor(editorOptions);
  let host;
  const { connectors, calls } = createFakeConnectors({
    editor,
    afterSaveWrite: async () => { if (mutate) await mutate(editor, rowId(serverName), host); await replaceDuring(host, serverName); },
  });
  host = hostFor({ connectors, editor });
  await addSource(host, serverName);
  await conflict(host.call('manager_mcp_import_to_connector', { serverName }));
  assert.deepEqual((await diskState(home)).mcp.map((s) => s.serverName), [serverName]);
  assert.equal(calls.setEnabled.length + calls.remove.length, 0);
  assert.deepEqual(await journal(home), []);
  await check({ home, editor, host });
}
test('#1-#4/#11 external cwd/args, lock wait, commit-read, after-commit, and entry identity keep the changed row and source', async () => {
  const cases = [
    ['cwd', 'cwdkeep', async (e, id) => e.debug.externalEditConfig(id, (c) => ({ ...c, cwd: '/other-cwd' })), (r) => assert.equal(r.config.cwd, '/other-cwd')],
    ['args', 'argkeep', async (e, id) => e.debug.externalEditConfig(id, (c) => ({ ...c, args: ['other-writer'] })), (r) => assert.deepEqual(r.config.args, ['other-writer'])],
    ['lock-wait', 'lockkeep', null, (r) => assert.deepEqual(r.config.args, ['winner'])],
    ['commit-read', 'nonlock', null, (r) => assert.deepEqual(r.config.args, ['non-lock'])],
    ['identity', 'identity', async (e, id) => e.debug.externalReplaceRow(id, { id, config: { ...rawStdio('identity'), args: ['new-identity'] } }), (r) => assert.deepEqual(r.config.args, ['new-identity'])],
  ];
  for (const [label, serverName, mutate, assertRow] of cases) {
    const id = rowId(serverName);
    const editorOptions = label === 'lock-wait'
      ? { beforeExclusive: (e, n) => { if (n !== 2) return; e.debug.externalEditConfig(id, (c) => ({ ...c, args: ['winner'] })); e.debug.externalReconcile(); } }
      : label === 'commit-read' ? { beforeCommitRead: async (e, n) => { if (n === 1) e.debug.externalEditConfig(id, (c) => ({ ...c, args: ['non-lock'] })); } } : {};
    await rollbackCase({
      serverName, editorOptions, mutate,
      check: async ({ editor }) => {
        const row = editor.debug.rows().find((r) => r.id === id);
        assert.ok(row, label);
        assert.deepEqual(editor.debug.overrides(), [], label);
        assertRow(row);
      },
    });
  }
  await rollbackCase({ serverName: 'nonlock', editorOptions: { beforeCommitRead: async (e, n) => { if (n === 1) e.debug.externalAddOverride({ id: rowId('nonlock'), config: { serverName: 'wrong' } }); } }, check: async ({ editor }) => assert.ok(editor.debug.overrides().some((o) => o.id === rowId('nonlock'))) });
  await rollbackCase({ serverName: 'nonlock', editorOptions: { afterCommitWrite: async (e, n) => { if (n === 1) e.debug.externalAddRow({ id: rowId('nonlock'), config: rawStdio('nonlock', 'cmd', ['post-commit']) }); } }, check: async ({ editor }) => assert.deepEqual(editor.debug.rows().find((r) => r.id === rowId('nonlock')).config.args, ['post-commit']) });
});
test('#5/#6 disabled source with external cwd/args or second writer keeps on row and disabled source', async () => {
  for (const field of ['cwd', 'args']) {
    for (const reconcileLoader of [false, true]) {
      const name = `paused${field}${reconcileLoader ? 'r' : 'd'}`;
      const id = rowId(name);
      await freshHome(name);
      const editor = createFakeEditor();
      const { connectors, calls } = createFakeConnectors({
        editor,
        afterSaveWrite: () => {
          editor.debug.externalEditConfig(id, (c) => (field === 'cwd' ? { ...c, cwd: '/other-cwd' } : { ...c, args: [...c.args, 'other-writer'] }));
          if (reconcileLoader) editor.debug.externalReconcile();
        },
      });
      const host = hostFor({ connectors, editor });
      await addSource(host, name);
      await host.call('manager_mcp_toggle', { serverName: name, enabled: false });
      await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }));
      const row = editor.debug.rows().find((r) => r.id === id);
      if (field === 'cwd') assert.equal(row.config.cwd, '/other-cwd'); else assert.deepEqual(row.config.args, ['other-writer']);
      assert.equal(rowsFromEditor(editor).find((r) => r.id === id)?.state, 'on');
      assert.deepEqual(editor.debug.overrides(), []);
      assert.deepEqual((await diskState()).mcp.map((m) => [m.serverName, m.enabled]), [[name, false]]);
      assert.equal(calls.setEnabled.length + calls.remove.length, 0);
    }
  }
});
test('#7/#8 disabled clean import succeeds off; enabled clean rollback removes only the exact row', async () => {
  {
    const name = 'pausedok';
    const { connectors, editor, calls } = createFakeConnectors();
    const host = hostFor({ connectors, editor });
    await addSource(host, name, { args: ['--one'] });
    await host.call('manager_mcp_toggle', { serverName: name, enabled: false });
    assert.deepEqual(await host.call('manager_mcp_import_to_connector', { serverName: name }), { serverName: name });
    assert.equal(calls.watch.length, 1);
    assert.equal(calls.setEnabled.length + calls.remove.length, 0);
    assert.deepEqual(editor.debug.overrides(), [{ id: rowId(name), disabled: true }]);
    assert.equal(rowsFromEditor(editor).find((r) => r.id === rowId(name))?.state, 'off');
    assert.deepEqual((await diskState()).mcp, []);
    assert.deepEqual(await journal(), []);
    const restarted = hostFor({ editor, connectors: { editor, watchServers: async function* () { yield { available: true, revision: 'r', servers: clone(rowsFromEditor(editor)) }; } } });
    assert.deepEqual((await restarted.call('manager_mcp_list')).servers, []);
    assert.equal(rowsFromEditor(editor).find((r) => r.id === rowId(name))?.state, 'off');
  }
  {
    const name = 'rollbackctl';
    let host;
    const { connectors, editor, calls } = createFakeConnectors({ afterSaveWrite: async () => replaceDuring(host, name) });
    host = hostFor({ connectors, editor });
    await addSource(host, name);
    await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }));
    assert.deepEqual(editor.debug.rows(), []);
    assert.deepEqual(editor.debug.overrides(), []);
    assert.deepEqual((await diskState()).mcp.map((m) => m.command), ['replacement-cmd']);
    assert.equal(calls.setEnabled.length + calls.remove.length, 0);
  }
});
test('#9 existing same id/name/override/inherited or stale-loader rows conflict with zero side effects', async () => {
  const variants = [
    ['preA', (e) => e.debug.externalAddRow({ id: rowId('preA'), config: rawStdio('preA') })],
    ['preB', (e) => e.debug.externalAddRow({ id: rowId('preB'), config: { ...rawStdio('preB'), command: 'other' } })],
    ['preC', (e) => e.debug.externalAddRow({ id: 'mcp-server-custom', config: rawStdio('preC') })],
    ['preD', (e) => { e.debug.externalAddRow({ id: rowId('preD'), config: rawStdio('preD') }); e.debug.externalAddOverride({ id: rowId('preD'), config: rawStdio('preD') }); }],
    ['preE', (e) => e.debug.externalAddRow({ id: rowId('preE'), config: rawStdio('preE') }, { reconcile: false })],
  ];
  for (const [name, seed] of variants) {
    await freshHome(name);
    const editor = createFakeEditor();
    if (name !== 'preE') { seed(editor); editor.debug.externalReconcile(); }
    const { connectors, calls } = createFakeConnectors({ editor });
    const host = hostFor({ connectors, editor });
    await addSource(host, name);
    if (name === 'preE') seed(editor);
    const before = clone(editor.debug.state());
    const creates = host.loaderCalls.filter((c) => c.op === 'create').length;
    await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }));
    assert.equal(calls.save.length, 0, name);
    assert.equal(calls.watch.length, 1, name);
    assert.equal(calls.setEnabled.length + calls.remove.length, 0, name);
    assert.equal(host.loaderCalls.filter((c) => c.op === 'create').length, creates, name);
    assert.equal(host.loaderCalls.filter((c) => c.op === 'remove').length, 0, name);
    assert.deepEqual((await diskState()).mcp.map((m) => m.serverName), [name], name);
    assert.deepEqual(editor.debug.state(), before, name);
    assert.deepEqual(await journal(), [], name);
  }
  await freshHome('inherited');
  const name = 'preInherited';
  const editor = createFakeEditor();
  const list = { available: true, revision: 'r', servers: [{ id: rowId(name), name, state: 'on', inherited: true, raw: rawStdio(name) }] };
  const { connectors, calls } = createFakeConnectors({ editor, lists: [list] });
  const host = hostFor({ connectors, editor });
  await addSource(host, name);
  await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }));
  assert.equal(calls.save.length + calls.setEnabled.length + calls.remove.length, 0);
  assert.deepEqual(editor.debug.rows(), []);
});
test('#10 every editable field mismatch and override preserves the row and source on rollback and disable', async () => {
  const fields = [
    ['args', (c) => ({ ...c, args: ['changed'] })], ['cwd', (c) => ({ ...c, cwd: '/changed' })],
    ['env', (c) => ({ ...c, env: { ...c.env, EXTRA: '1' } })], ['command', (c) => ({ ...c, command: 'changed-cmd' })],
    ['url', (c) => ({ ...c, url: 'https://changed.example/mcp' }), true], ['headers', (c) => ({ ...c, headers: { 'X-Changed': '1' } }), true],
  ];
  for (const [label, change, http = false] of fields) {
    for (const mode of ['change', 'config-override', 'disabled-override']) {
      const name = `ef${label}${mode}`;
      const id = rowId(name);
      let host;
      const editor = createFakeEditor();
      const { connectors } = createFakeConnectors({
        editor,
        afterSaveWrite: async () => {
          if (mode === 'config-override') editor.debug.externalAddOverride({ id, config: { serverName: 'changed' } });
          else if (mode === 'disabled-override') editor.debug.externalAddOverride({ id, disabled: true });
          else editor.debug.externalEditConfig(id, change);
          await replaceDuring(host, name);
        },
      });
      host = hostFor({ connectors, editor });
      await addSource(host, http ? { serverName: name, transport: 'streamable-http', url: 'https://original.example/mcp' } : stdio(name));
      await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }));
      assert.ok(editor.debug.rows().some((r) => r.id === id) && (await diskState()).mcp.some((m) => m.serverName === name), name);
    }
    for (const mode of ['change', 'disabled-override']) {
      const name = `df${label}${mode}`;
      const id = rowId(name);
      const editor = createFakeEditor();
      const { connectors } = createFakeConnectors({
        editor,
        afterSaveWrite: () => (mode === 'disabled-override' ? editor.debug.externalAddOverride({ id, disabled: true }) : editor.debug.externalEditConfig(id, change)),
      });
      const host = hostFor({ connectors, editor });
      await addSource(host, http ? { serverName: name, transport: 'streamable-http', url: 'https://original.example/mcp' } : stdio(name));
      await host.call('manager_mcp_toggle', { serverName: name, enabled: false });
      await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }));
      assert.ok(editor.debug.rows().some((r) => r.id === id) && (await diskState()).mcp.some((m) => m.serverName === name), name);
      if (mode === 'disabled-override') assert.deepEqual(editor.debug.overrides(), [{ id, disabled: true }]);
      else assert.equal(editor.debug.overrides().some((o) => o.id === id && o.disabled === true), false);
    }
  }
});
test('#12 source ABA and official row delete/recreate ABA preserve the new source/row', async () => {
  {
    const name = 'sourceaba';
    let host;
    const descriptor = stdio(name, { args: ['--same'] });
    const { connectors, editor } = createFakeConnectors({ afterSaveWrite: async () => { await host.call('manager_mcp_remove', { serverName: name }); await host.call('manager_mcp_add', descriptor); } });
    host = hostFor({ connectors, editor });
    await addSource(host, name, { args: ['--same'] });
    const initial = (await diskState()).mcp[0].instanceId;
    await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }));
    assert.deepEqual(editor.debug.rows(), []);
    assert.notEqual((await diskState()).mcp[0].instanceId, initial);
  }
  await freshHome('rowaba');
  const name = 'rowaba';
  const id = rowId(name);
  let host;
  const editor = createFakeEditor();
  const { connectors } = createFakeConnectors({
    editor,
    afterSaveWrite: async () => {
      editor.debug.externalRemoveRow(id);
      editor.debug.externalAddRow({ id, config: { ...rawStdio(name), args: ['recreated'] } });
      await replaceDuring(host, name);
    },
  });
  host = hostFor({ connectors, editor });
  await addSource(host, name);
  await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }));
  assert.deepEqual(editor.debug.rows().find((r) => r.id === id).config.args, ['recreated']);
});
test('#13 source write failure cleans exact row, restores mount, and residual-keeps a changed row', async () => {
  const { connectors, editor, calls } = createFakeConnectors();
  const host = hostFor({ connectors, editor });
  await addSource(host, 'statefail');
  const dir = join(stateHome, 'mcp-skill-manager');
  await chmod(dir, 0o500);
  try { await conflict(host.call('manager_mcp_import_to_connector', { serverName: 'statefail' }), 'write-failed'); } finally { await chmod(dir, 0o700); }
  assert.deepEqual(editor.debug.rows(), []);
  assert.equal(calls.remove.length, 0);
  assert.deepEqual((await diskState()).mcp.map((m) => m.serverName), ['statefail']);
  assert.equal(host.loaderCalls.filter((c) => c.op === 'create').length, 2);
  assert.equal((await host.call('manager_mcp_list')).servers[0].live, true);
  assert.deepEqual(await journal(), []);
  await freshHome('statefailchange');
  const name = 'statefailchange';
  const id = rowId(name);
  let targetSyncs = 0;
  const editor2 = createFakeEditor({
    beforeSynchronize: (_i, entry) => {
      if (entry.options.id !== id) return;
      targetSyncs += 1;
      if (targetSyncs === 2) editor2.debug.externalEditConfig(id, (c) => ({ ...c, args: ['concurrent-edit'] }));
    },
  });
  const second = createFakeConnectors({ editor: editor2 });
  const host2 = hostFor({ connectors: second.connectors, editor: editor2 });
  await addSource(host2, name);
  const dir2 = join(stateHome, 'mcp-skill-manager');
  await chmod(dir2, 0o500);
  let message;
  try { await assert.rejects(host2.call('manager_mcp_import_to_connector', { serverName: name }), (e) => { message = e.message; return e.code === 'write-failed'; }); } finally { await chmod(dir2, 0o700); }
  assert.ok(message.includes(id));
  assert.deepEqual(editor2.debug.rows().find((r) => r.id === id).config.args, ['concurrent-edit']);
  assert.equal(host2.loaderCalls.filter((c) => c.op === 'create').length, 1);
});
test('#14 stale before/after rename and startup journal reconciliation', async () => {
  await freshHome('stalebefore');
  {
    const name = 'stalebefore';
    let host;
    const editor = createFakeEditor();
    const { connectors } = createFakeConnectors({ editor, afterSaveWrite: async () => { await host.dispose(); } });
    host = hostFor({ connectors, editor });
    await addSource(host, name);
    await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }), 'stale-generation');
    assert.deepEqual(editor.debug.rows(), []);
    assert.deepEqual((await diskState()).mcp.map((m) => m.serverName), [name]);
    assert.deepEqual(await journal(), []);
  }
  await freshHome('staleafter');
  {
    const name = 'staleafter';
    const originalRename = fsp.rename;
    const { connectors, editor } = createFakeConnectors();
    const host = hostFor({ connectors, editor });
    await addSource(host, name);
    let disposePromise;
    fsp.rename = async (from, to) => {
      const result = await originalRename(from, to);
      if (String(to).endsWith('state.json') && String(from).includes('.state.')) { disposePromise = host.dispose(); await disposePromise; }
      return result;
    };
    syncBuiltinESMExports();
    try { await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }), 'stale-generation'); } finally { fsp.rename = originalRename; syncBuiltinESMExports(); if (disposePromise) await disposePromise.catch(() => {}); }
    assert.deepEqual((await diskState()).mcp, []);
    assert.ok(editor.debug.rows().some((r) => r.id === rowId(name)));
    assert.deepEqual(await journal(), []);
  }
  await freshHome('journal');
  {
    const base = { transport: 'stdio', command: 'cmd', args: [], env: {}, addedByUser: true };
    const sources = ['jcreated', 'joff', 'jchanged', 'jprep', 'jsourcereplaced'].map((serverName, i) => ({ ...base, serverName, instanceId: `id-${i}`, enabled: serverName !== 'joff' }));
    await writeState(stateHome, sources);
    const editor = createFakeEditor({
      rows: ['jcreated', 'joff', 'jprep', 'jcommitted', 'jgone', 'jsourcereplaced'].map((n) => ({ id: rowId(n), config: rawStdio(n) })).concat([{ id: rowId('jchanged'), config: { ...rawStdio('jchanged'), args: ['external'] } }]),
      overrides: [{ id: rowId('joff'), disabled: true }],
    });
    const find = (n) => sources.find((s) => s.serverName === n);
    const rec = (serverName, phase, source) => ({ attemptId: `a-${serverName}`, serverName, sourceFingerprint: source ? fp(source) : '{}', rowId: rowId(serverName), expectedRaw: rawStdio(serverName), expectedRawHash: 'h', phase, createdAt: 'x', updatedAt: 'x' });
    await writeJournal(stateHome, [
      rec('jcreated', 'official-created', find('jcreated')), rec('joff', 'official-off', find('joff')),
      rec('jchanged', 'official-created', find('jchanged')), rec('jprep', 'prepared', find('jprep')),
      rec('jcommitted', 'committed', undefined), rec('jgone', 'official-created', { ...base, serverName: 'jgone', instanceId: 'id-gone', enabled: true }),
      rec('jsourcereplaced', 'official-created', { ...base, serverName: 'jsourcereplaced', instanceId: 'id-old', enabled: true }),
    ]);
    await hostFor({ editor, connectors: { editor, watchServers: async function* () { yield { available: true, revision: 'r', servers: clone(rowsFromEditor(editor)) }; } } });
    await waitUntil(async () => (await journal()).length === 0, 'journal recovery', 2000);
    const remaining = editor.debug.rows();
    for (const gone of ['jcreated', 'joff']) assert.equal(remaining.some((r) => r.id === rowId(gone)), false, gone);
    assert.equal(editor.debug.overrides().some((o) => o.id === rowId('joff')), false);
    assert.deepEqual(remaining.find((r) => r.id === rowId('jchanged')).config.args, ['external']);
    for (const kept of ['jprep', 'jcommitted', 'jgone', 'jsourcereplaced']) assert.ok(remaining.some((r) => r.id === rowId(kept)), kept);
  }
  await freshHome('corrupt');
  const { connectors, editor } = createFakeConnectors();
  const host = hostFor({ connectors, editor });
  await addSource(host, 'corrupt');
  await mkdir(join(stateHome, 'mcp-skill-manager'), { recursive: true });
  await writeFile(join(stateHome, 'mcp-skill-manager', 'import-journal.json'), '{not json', 'utf8');
  assert.deepEqual(await host.call('manager_mcp_import_to_connector', { serverName: 'corrupt' }), { serverName: 'corrupt' });
});
test('#15 missing conditional editor capabilities refuse imports with zero side effects and no fallback', async () => {
  const methods = ['exclusive', 'synchronize', 'commit', 'configuration', 'entries'];
  for (const missing of methods) {
    for (const enabled of [true, false]) {
      await freshHome(`cap${missing}${enabled}`);
      const base = createFakeEditor();
      const editor = {};
      for (const method of methods) if (method !== missing) editor[method] = base[method].bind(base);
      editor.debug = base.debug;
      const { connectors, calls } = createFakeConnectors({ editor });
      connectors.watchServers = async function* () { yield { available: true, revision: 'r', servers: [] }; };
      const name = `nocap${missing}${enabled ? 'on' : 'off'}`;
      const host = hostFor({ connectors, editor });
      await addSource(host, name);
      if (!enabled) await host.call('manager_mcp_toggle', { serverName: name, enabled: false });
      const creates = host.loaderCalls.filter((c) => c.op === 'create').length;
      const removes = host.loaderCalls.filter((c) => c.op === 'remove').length;
      await assert.rejects(host.call('manager_mcp_import_to_connector', { serverName: name }), (e) => e.code === 'unavailable' && /configuration editor/.test(e.message));
      assert.equal(calls.watch.length + calls.save.length + calls.setEnabled.length + calls.remove.length, 0);
      assert.equal(host.loaderCalls.filter((c) => c.op === 'create').length, creates);
      assert.equal(host.loaderCalls.filter((c) => c.op === 'remove').length, removes);
    }
  }
});
test('#16 twenty-four concurrent imports settle without deadlocks or cross-row deletion', async () => {
  const editor = createFakeEditor();
  const { connectors, calls } = createFakeConnectors({ editor });
  const host = hostFor({ connectors, editor });
  const names = Array.from({ length: 24 }, (_, i) => `burst${i}`);
  for (const name of names) await addSource(host, name);
  const started = Date.now();
  const results = await Promise.all(names.map((serverName) => host.call('manager_mcp_import_to_connector', { serverName })));
  assert.ok(Date.now() - started < 15000);
  assert.deepEqual(results, names.map((serverName) => ({ serverName })));
  assert.deepEqual((await diskState()).mcp, []);
  assert.equal(editor.debug.rows().length, 24);
  assert.deepEqual(editor.debug.overrides(), []);
  assert.equal(calls.setEnabled.length + calls.remove.length, 0);
  assert.deepEqual(await journal(), []);
});
test('#17 dual-process lock protocol: a child writer holds both locks and changes the row before commit', async () => {
  const root = await mkdtemp(join(TMP, 'msm-import-tx-lock-'));
  homes.push(root);
  process.env.DSH_HOME = join(root, 'dsh-home');
  await mkdir(join(root, 'dsh-home'), { recursive: true });
  const profileDir = join(root, 'profiles', 'web');
  const patchFile = join(profileDir, 'cordis.patch.yml');
  const homePatch = join(root, 'cordis.patch.yml');
  const markerDir = join(root, 'markers');
  await mkdir(markerDir, { recursive: true });
  const name = 'lockchild';
  const id = rowId(name);
  let child; let host;
  const editor = createFileEditor({ file: patchFile, profileDir, homePatchPath: homePatch, waitMs: 8000 });
  const { connectors, calls } = createFakeConnectors({
    editor,
    afterSaveWrite: async () => {
      child = spawn(process.execPath, [LOCK_WRITER.pathname, profileDir, homePatch, patchFile, id, markerDir, 'child-writer'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.exited = new Promise((resolve, reject) => child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`lock writer ${code}: ${stderr}`)))));
      await waitUntil(async () => { try { await readFile(join(markerDir, 'locked'), 'utf8'); return true; } catch { return false; } }, 'child locks', 400);
      await replaceDuring(host, name);
      await writeFile(join(markerDir, 'release'), `${process.pid}\n`, 'utf8');
    },
  });
  host = hostFor({ connectors, editor });
  await addSource(host, name);
  await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }));
  await child.exited;
  const patch = JSON.parse(await readFile(patchFile, 'utf8'));
  assert.deepEqual(patch.rows.find((r) => r.id === id).config.args, ['child-writer']);
  assert.deepEqual(patch.overrides, []);
  assert.deepEqual((await diskState(join(root, 'dsh-home'))).mcp.map((m) => m.serverName), [name]);
  assert.equal(calls.setEnabled.length + calls.remove.length, 0);
});
test('#18 credential references stay protected on conflict and only owned unused refs are released', async () => {
  const name = 'credenv';
  const id = rowId(name);
  const ref = 'MCP_CREDENV_ENV_API_KEY';
  {
    let host;
    const editor = createFakeEditor();
    const { connectors } = createFakeConnectors({ editor, afterSaveWrite: async () => { editor.debug.externalEditConfig(id, (c) => ({ ...c, args: ['keep-ref'] })); await replaceDuring(host, name); } });
    host = hostFor({ connectors, editor });
    await addSource(host, name, { env: { API_KEY: 'secret' } });
    await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }));
    assert.deepEqual(host.credentialsCalls, []);
    assert.equal(editor.debug.rows().find((r) => r.id === id).config.env.API_KEY, `\${credential:${ref}}`);
  }
  for (const shared of [true, false]) {
    await freshHome(`cred${shared}`);
    let host;
    const editor = createFakeEditor({ rows: shared ? [{ id: 'mcp-server-other', config: { serverName: 'other', transport: 'stdio', command: 'cmd', args: [], env: { SHARED: `\${credential:${ref}}` } } }] : [] });
    const { connectors } = createFakeConnectors({ editor, afterSaveWrite: async () => replaceDuring(host, name) });
    host = hostFor({ connectors, editor });
    await addSource(host, name, { env: { API_KEY: 'secret' } });
    await conflict(host.call('manager_mcp_import_to_connector', { serverName: name }));
    assert.equal(editor.debug.rows().some((r) => r.id === id), false);
    assert.equal(host.credentialsCalls.includes(ref), !shared);
    if (!shared) assert.deepEqual(host.credentialsCalls, [ref]);
  }
});
const SOURCE_BASE = { transport: 'stdio', command: 'cmd', args: [], env: {}, addedByUser: true };
const fingerprintOf = (s) => JSON.stringify({ serverName: s.serverName, transport: s.transport, command: s.command ?? null, args: [...(s.args ?? [])], env: Object.entries(s.env ?? {}).sort(([a], [b]) => a.localeCompare(b)), url: s.url ?? null, enabled: s.enabled, addedByUser: s.addedByUser, instanceId: s.instanceId ?? null });
function sourceDigestOf(s) { return createHash('sha256').update(fingerprintOf(s)).digest('hex'); }
function recoveryRecord(serverName, source, phase) {
  return {
    attemptId: `recover-${serverName}`, serverName, sourceDigest: sourceDigestOf(source), rowId: rowId(serverName), expectedRaw: rawStdio(serverName),
    expectedRawHash: createHash('sha256').update(JSON.stringify(rawStdio(serverName))).digest('hex'), preexistingRefs: [], phase,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:01.000Z',
  };
}
test('#1 recovery re-reads journal and state under the exclusive lock and abandons a completed import', async () => {
  for (const mode of ['journal-gone', 'source-committed', 'phase-changed']) {
    const name = `recover${mode === 'journal-gone' ? 'gone' : mode === 'source-committed' ? 'src' : 'phase'}`;
    await freshHome(name);
    const id = rowId(name);
    const source = { ...SOURCE_BASE, serverName: name, instanceId: `id-${name}`, enabled: true };
    await writeState(stateHome, [source]);
    await writeJournal(stateHome, [recoveryRecord(name, source, 'official-created')]);
    const credentialsCalls = [];
    let mutated = false;
    const hooked = createFakeEditor({
      rows: [{ id, config: rawStdio(name) }],
      beforeExclusive: async () => {
        if (mutated) return;
        mutated = true;
        if (mode === 'journal-gone') {
          await rm(join(stateHome, 'mcp-skill-manager', 'import-journal.json'), { force: true });
          await writeState(stateHome, []);
        } else if (mode === 'source-committed') {
          await writeState(stateHome, []);
        } else {
          const records = await journal();
          await writeJournal(stateHome, records.map((item) => ({ ...item, phase: 'committed', updatedAt: '2026-01-01T00:00:02.000Z' })));
        }
      },
    });
    const second = hostFor({ editor: hooked, connectors: createFakeConnectors({ editor: hooked }).connectors, credentials: { async unset(ref) { credentialsCalls.push(ref); } } });
    if (mode === 'phase-changed') {
      await waitUntil(async () => (await journal())[0]?.phase === 'committed', `recovery observed ${mode}`, 2000);
      await delay(60);
      assert.equal((await journal()).length, 1, `${mode}: abandoned recovery leaves the newer phase record for its owner`);
    } else {
      await waitUntil(async () => (await journal()).length === 0, `recovery cleaned ${mode}`, 2000);
      await delay(30);
    }
    assert.ok(mutated, `${mode}: recovery acquired the lock`);
    assert.ok(hooked.debug.rows().some((r) => r.id === id), `${mode}: completed official row is preserved`);
    assert.deepEqual(credentialsCalls, [], `${mode}: no credential release for another host's committed import`);
    assert.deepEqual(hooked.debug.overrides(), []);
    await second.dispose();
  }
});
test('#2 rollback preserves preexisting credential templates and locally referenced values', async () => {
  const name = 'rollback';
  const id = rowId(name);
  await freshHome(name);
  const sibling = { ...SOURCE_BASE, serverName: 'sibling', instanceId: 'id-sibling', enabled: false, env: { LEGACY: '${credential:MCP_ROLLBACK_EXISTING}', OWN: '${credential:MCP_SIBLING_ENV_OWN}' } };
  const rollback = { ...SOURCE_BASE, serverName: name, instanceId: 'id-roll', enabled: true, env: { LEGACY: '${credential:MCP_ROLLBACK_EXISTING}', ITEM: 'W5_SECRET_VALUE' } };
  await writeState(stateHome, [sibling, rollback]);
  const editor = createFakeEditor();
  let host;
  const { connectors } = createFakeConnectors({ editor, afterSaveWrite: async () => replaceDuring(host, name) });
  host = hostFor({ connectors, editor });
  await assert.rejects(host.call('manager_mcp_import_to_connector', { serverName: name }), (e) => e.code === 'conflict');
  assert.equal(editor.debug.rows().some((r) => r.id === id), false);
  assert.deepEqual(host.credentialsCalls, ['MCP_ROLLBACK_ENV_ITEM'], 'only the newly created unused credential with the shared prefix is released');
  assert.equal(host.credentialsCalls.includes('MCP_ROLLBACK_EXISTING'), false, 'the shared pre-existing template survives even though it matches the import prefix');
  assert.equal(host.credentialsCalls.includes('MCP_SIBLING_ENV_OWN'), false);
});
test('#2b rollback preserves pre-existing templates and credentials that resolved before the import', async () => {
  const name = 'template';
  const id = rowId(name);
  await freshHome(name);
  const source = { ...SOURCE_BASE, serverName: name, instanceId: 'id-existing', enabled: true, env: { KEEP: '${credential:MCP_TEMPLATE_KEEP}', ITEM: 'W5_SECRET_VALUE', EXISTING: 'OLD_SECRET_VALUE', NEW: 'NEW_SECRET_VALUE' } };
  await writeState(stateHome, [source]);
  const editor = createFakeEditor();
  let host;
  const { connectors } = createFakeConnectors({ editor, afterSaveWrite: async () => replaceDuring(host, name) });
  host = hostFor({
    connectors,
    editor,
    credentials: {
      async describe(ref) {
        return ['MCP_TEMPLATE_KEEP', 'MCP_TEMPLATE_ENV_EXISTING'].includes(ref)
          ? { configured: true, source: 'file', writable: true }
          : { configured: false, writable: true };
      },
      async unset(ref) { host.credentialsCalls.push(ref); },
    },
  });
  await assert.rejects(host.call('manager_mcp_import_to_connector', { serverName: name }), (e) => e.code === 'conflict');
  assert.equal(editor.debug.rows().some((r) => r.id === id), false);
  assert.deepEqual([...host.credentialsCalls].sort(), ['MCP_TEMPLATE_ENV_ITEM', 'MCP_TEMPLATE_ENV_NEW'], 'only the newly created unused credentials are released');
  assert.equal(host.credentialsCalls.includes('MCP_TEMPLATE_KEEP'), false, 'the pre-existing template is preserved');
  assert.equal(host.credentialsCalls.includes('MCP_TEMPLATE_ENV_EXISTING'), false, 'the already configured credential is preserved');
});
test('#B1 enabled commit rejects any external override, including same-id config and disabled:false shields', async () => {
  for (const variant of ['masked-config', 'disabled-false', 'extra-disabled']) {
    const name = `shield${variant.replace(/[^a-z]/g, '')}`;
    await freshHome(name);
    const id = rowId(name);
    const second = createFakeEditor();
    const { connectors } = createFakeConnectors({
      editor: second,
      afterSaveWrite: () => {
        if (variant === 'masked-config') {
          second.debug.externalEditConfig(id, (c) => ({ ...c, args: [...c.args, 'external'] }));
          second.debug.externalAddOverride({ id, config: { ...rawStdio(name), args: ['--flag'] } });
        } else if (variant === 'disabled-false') second.debug.externalAddOverride({ id, disabled: false });
        else second.debug.externalAddOverride({ id, disabled: true });
      },
    });
    const host = hostFor({ connectors, editor: second });
    await addSource(host, name, { args: ['--flag'] });
    await assert.rejects(host.call('manager_mcp_import_to_connector', { serverName: name }), (e) => e.code === 'conflict', variant);
    assert.ok(second.debug.rows().some((r) => r.id === id), `${variant}: official insert stays`);
    assert.ok((await diskState()).mcp.some((m) => m.serverName === name), `${variant}: local source stays`);
    assert.equal(host.credentialsCalls.length, 0, variant);
  }
});
test('#B2 import journal stores only a source digest and credential references, never plain env values', async () => {
  const name = 'journalsecret';
  const secret = 'W5_ONLY_PLAIN_SECRET_VALUE';
  await freshHome(name);
  let captured;
  let created;
  const editor = createFakeEditor();
  const { connectors } = createFakeConnectors({
    editor,
    beforeSave: async () => {
      captured = await journal();
      assert.equal(captured.length, 1);
      assert.equal(captured[0].phase, 'prepared');
    },
    afterSaveWrite: async () => {
      created = await journal();
      assert.equal(created.length, 1);
      assert.equal(created[0].phase, 'prepared');
    },
  });
  const host = hostFor({ connectors, editor });
  await addSource(host, name, { env: { API_KEY: secret, TEMPLATE: '${credential:EXISTING_KEY}' } });
  assert.deepEqual(await host.call('manager_mcp_import_to_connector', { serverName: name }), { serverName: name });
  const raw = JSON.stringify([...captured, ...created]);
  assert.equal(raw.includes(secret), false, 'no plain env value in the import journal during save');
  for (const sample of [captured[0], created[0]]) {
    assert.match(sample.sourceDigest, /^[a-f0-9]{64}$/);
    assert.equal('sourceFingerprint' in sample, false);
    assert.deepEqual(sample.preexistingRefs, ['EXISTING_KEY']);
  }
  const stat = await fsp.stat(join(stateHome, 'mcp-skill-manager', 'import-journal.json'));
  assert.equal(stat.mode & 0o077, 0, 'journal is owner-only');
  await freshHome('journaldigestrecover');
  const source = { ...SOURCE_BASE, serverName: name, instanceId: 'id-journal', enabled: true, env: { API_KEY: secret } };
  await writeState(stateHome, [source]);
  const record = { ...captured[0], serverName: name, sourceDigest: sourceDigestOf(source), rowId: rowId(name), expectedRaw: rawStdio(name), phase: 'official-created' };
  await writeJournal(stateHome, [record]);
  const recoveryEditor = createFakeEditor({ rows: [{ id: rowId(name), config: rawStdio(name) }] });
  const recoveryHost = hostFor({ editor: recoveryEditor, connectors: createFakeConnectors({ editor: recoveryEditor }).connectors });
  await waitUntil(async () => (await journal()).length === 0, 'digest recovery', 2000);
  assert.equal(recoveryEditor.debug.rows().some((r) => r.id === rowId(name)), false);
  assert.ok((await diskState()).mcp.some((m) => m.serverName === name));
  await recoveryHost.dispose();
});
