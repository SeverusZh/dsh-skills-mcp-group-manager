/** Real DSH Web host race matrix (`npm run test:host-race`), fresh HOME/DSH_HOME under /var/tmp per scenario. */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const raceDir = dirname(fileURLToPath(import.meta.url));
const evidenceRoot = process.env.W5_EVIDENCE_DIR ?? '/var/tmp/w5-v2-evidence';
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const fixture = `import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const [, , delayMs = '0', logFile = ''] = process.argv;
const log = (event) => logFile && appendFileSync(logFile, JSON.stringify({ t: Date.now(), pid: process.pid, event }) + '\\n');
log('start');
createInterface({ input: process.stdin }).on('line', (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return;
  const respond = () => {
    const result = req.method === 'initialize' ? { protocolVersion: req.params.protocolVersion, serverInfo: { name: 'w5-fixture', version: '1.0.0' }, capabilities: { tools: {} } } : req.method === 'tools/list' ? { tools: [{ name: 'echo', description: 'W5 fixture', inputSchema: { type: 'object', properties: {} } }] } : {};
    log(req.method); process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
  };
  if (req.method === 'initialize' && Number(delayMs) > 0) setTimeout(respond, Number(delayMs)); else respond();
});
process.on('SIGTERM', () => process.exit(0));
`;
function parseArgs(argv) {
  const hosts = []; let only;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--host') { const [label, root] = argv[++i].split('='); if (!label || !root) throw new Error('--host expects label=path'); hosts.push({ label, root }); }
    else if (argv[i] === '--only') only = argv[++i]; else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (hosts.length === 0 && process.env.HOST_ROOTS) for (const item of process.env.HOST_ROOTS.split(',').filter(Boolean)) { const [label, root] = item.split('='); hosts.push({ label, root }); }
  return { hosts, only };
}
const { hosts, only } = parseArgs(process.argv.slice(2));
if (hosts.length === 0) { console.error('usage: node tests/host-race/run.mjs --host <label>=<hostRoot> [--only <scenario>]'); process.exit(2); }
async function snapshotRealDsh() {
  const target = join(homedir(), '.dsh'); const out = [];
  try {
    const walk = async (dir, prefix) => { for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) { const info = await stat(join(dir, entry.name)); out.push(`${prefix}${entry.name}:${info.isDirectory() ? 'd' : 'f'}:${info.mtimeMs}`); if (entry.isDirectory() && prefix.length < 16) await walk(join(dir, entry.name), `${prefix}${entry.name}/`); } };
    await walk(target, '');
  } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  return out;
}
function run(command, args, env, cwd, timeout = 90000) {
  const result = spawnSync(command, args, { env, cwd, encoding: 'utf8', timeout });
  if ((result.status ?? 1) !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${result.stdout}${result.stderr}`);
  return result;
}
async function waitFor(predicate, label, timeoutMs = 15000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs; let last;
  while (Date.now() < deadline) {
    try { const value = await predicate(); if (value) return value; last = value; } catch (error) { last = error.message; }
    await delay(intervalMs);
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
}
async function setup(ctx, name, seedPatch) {
  const root = await mkdtemp(join('/var/tmp', `w5-v2-race-${ctx.label}-${name}-`));
  const home = join(root, 'home'); const dshHome = join(root, 'dsh-home'); const markerDir = join(root, 'markers'); const tmp = join(root, 'tmp');
  for (const dir of [home, dshHome, markerDir, tmp]) await mkdir(dir, { recursive: true });
  const env = {
    HOME: home, DSH_HOME: dshHome, TMPDIR: tmp, PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local', 'share'),
    DSH_AGENTS_HOME: join(home, '.agents', 'agents'), DSH_TELEMETRY_DISABLED: '1', npm_config_cache: join(root, 'npm-cache'),
  };
  const profileDir = join(dshHome, 'profiles', 'web');
  const info = { ctx, name, root, env, markerDir, dshHome, profileDir, patchFile: join(profileDir, 'cordis.patch.yml'), homePatchPath: join(dshHome, 'cordis.patch.yml'), stateFile: join(dshHome, 'mcp-skill-manager', 'state.json'), fixturePath: join(root, 'stdio-fixture.mjs'), fixtureLog: join(root, 'stdio-fixture.log'), hosts: [], children: [], yaml: await import(`${ctx.hostRoot}/node_modules/yaml/dist/index.js`) };
  info.dshBin = join(ctx.hostRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  await writeFile(info.fixturePath, fixture, 'utf8'); await writeFile(info.fixtureLog, '', 'utf8');
  run(process.execPath, [info.dshBin, 'plugin', '--profile', 'web', 'add', ctx.tgz], env, root);
  const connectorsPatch = await readFile(join(ctx.hostRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-connectors', 'cordis.patch.yml'), 'utf8');
  info.basePatch = connectorsPatch;
  await writeFile(info.patchFile, seedPatch ? await seedPatch(info) : connectorsPatch, 'utf8');
  return info;
}
async function startHost(info) {
  const child = spawn(process.execPath, [info.dshBin, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'], { env: info.env, cwd: info.root, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const host = { child, chunks: '', stopped: false };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { host.chunks += chunk; });
  info.hosts.push(host);
  let url;
  for (let i = 0; i < 400 && !url; i += 1) {
    if (child.exitCode !== null) break;
    url = host.chunks.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_.~-]+/)?.[0];
    if (!url) await delay(50);
  }
  if (!url) throw new Error(`host startup timeout: ${host.chunks.replace(/token=\S+/g, 'token=<redacted>').slice(-600)}`);
  host.origin = new URL(url).origin;
  const exchange = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  if (exchange.status !== 303) throw new Error(`login returned ${exchange.status}`);
  host.cookie = exchange.headers.getSetCookie()[0].split(';')[0];
  host.rpc = async (method, args = {}) => {
    const response = await fetch(`${host.origin}/plugins/dsh-skills-mcp-group-manager/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: host.cookie, origin: host.origin }, body: JSON.stringify({ method, args }), signal: AbortSignal.timeout(30000) });
    return { status: response.status, ...(await response.json()) };
  };
  return host;
}
async function stopHost(host) {
  if (!host || host.stopped) return;
  host.stopped = true;
  if (host.child.exitCode === null && host.child.signalCode === null) {
    const exited = once(host.child, 'exit');
    try { host.child.kill('SIGTERM'); } catch {}
    await Promise.race([exited, delay(4000, undefined, { ref: false })]);
  }
  try { process.kill(-host.child.pid, 'SIGKILL'); } catch {}
}
function spawnTracked(info, script, args, timeout = 45000) {
  const child = spawn(process.execPath, [script, ...args], { env: info.env, cwd: info.root, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (data) => { stdout += data; }); child.stderr.on('data', (data) => { stderr += data; });
  const exited = new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeout);
    child.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code: code ?? 1, signal, stdout, stderr }); });
  });
  const tracked = { child, exited };
  info.children.push(tracked);
  return tracked;
}
const readPatch = (info) => readFile(info.patchFile, 'utf8');
const readState = async (info) => JSON.parse(await readFile(info.stateFile, 'utf8'));
function patchRow(info, text, id) {
  try { for (const item of info.yaml.parse(text)) if (Array.isArray(item?.insert)) { const row = item.insert.find((r) => r?.id === id); if (row) return row; } } catch {}
  return undefined;
}
function overrides(info, text, id) {
  try { return info.yaml.parse(text).filter((item) => item?.id === id && !Array.isArray(item?.insert)); } catch { return []; }
}
function effectiveConfig(info, text, id) {
  try { const o = info.yaml.parse(text).find((item) => item?.id === id && !Array.isArray(item?.insert) && item.config && typeof item.config === 'object'); if (o) return o.config; } catch {}
  return patchRow(info, text, id)?.config;
}
const waitPatchRow = (info, id, timeout = 12000) => waitFor(async () => { try { return patchRow(info, await readPatch(info), id) ?? false; } catch { return false; } }, `patch row ${id}`, timeout);
async function writePaddingJournal(info, megabytes = 100) {
  const dir = join(info.dshHome ?? join(info.root, 'dsh-home'), 'mcp-skill-manager');
  await mkdir(dir, { recursive: true });
  const now = new Date().toISOString();
  const record = { attemptId: `padding-${stamp}`, serverName: 'padding-record', sourceFingerprint: 'padding', rowId: 'mcp-server-padding', expectedRaw: {}, expectedRawHash: 'padding', phase: 'committed', createdAt: now, updatedAt: now, padding: 'x'.repeat(megabytes * 1024 * 1024) };
  const target = join(dir, 'import-journal.json');
  await writeFile(`${target}.tmp`, JSON.stringify({ version: 1, records: [record] }), 'utf8');
  await rename(`${target}.tmp`, target);
}
const descriptor = (info, serverName) => ({ serverName, transport: 'stdio', command: process.execPath, args: [info.fixturePath, info.markerDir, '0', info.fixtureLog], env: {} });
async function addSource(info, host, serverName) {
  if (!(await host.rpc('manager.mcp.add', descriptor(info, serverName))).ok) throw new Error('source add failed');
  await waitFor(async () => { const l = await host.rpc('manager.mcp.list'); return l.ok && l.value.servers.some((s) => s.serverName === serverName && s.live); }, `${serverName} live`, 20000, 50);
}
async function replaceSource(info, host, serverName) {
  if (!(await host.rpc('manager.mcp.remove', { serverName })).ok || !(await host.rpc('manager.mcp.add', descriptor(info, serverName))).ok) throw new Error('source replace failed');
}
async function coldRestart(info, expect) {
  const host = await startHost(info);
  try {
    const state = await host.rpc('manager.state.get'); const source = state.ok ? state.value.mcp.find((entry) => entry.serverName === expect.serverName) : undefined;
    if (!state.ok || (expect.sourceEnabled !== undefined && source?.enabled !== expect.sourceEnabled)) throw new Error('cold source mismatch');
    if (expect.rowId !== undefined) {
      await waitPatchRow(info, expect.rowId, 10000);
      const text = await readPatch(info); const config = effectiveConfig(info, text, expect.rowId);
      if (!JSON.stringify(expect.field === 'args' ? config?.args : config?.[expect.field]).includes(expect.value)) throw new Error('cold row lost value');
      if (expect.noDisabledOverride && overrides(info, text, expect.rowId).some((item) => item.disabled === true)) throw new Error('cold disabled override');
    }
    const listed = await host.rpc('manager.mcp.list'); if (!listed.ok) throw new Error('cold list failed'); return listed.value.servers;
  } finally { await stopHost(host); }
}
async function cleanup(info, detail) {
  for (const child of info.children) try { child.child.kill('SIGKILL'); } catch {}
  for (const host of info.hosts) await stopHost(host);
  const dir = join(evidenceRoot, 'host-race', `${info.ctx.label}-${info.name}-${stamp}`);
  await mkdir(dir, { recursive: true }).catch(() => {});
  for (const [name, source] of [['profile.patch.yml', info.patchFile], ['state.json', info.stateFile], ['stdio-fixture.log', info.fixtureLog]]) await copyFile(source, join(dir, name)).catch(() => {});
  for (const entry of await readdir(info.markerDir).catch(() => [])) if (entry.endsWith('.json') || entry.endsWith('.jsonl')) await copyFile(join(info.markerDir, entry), join(dir, entry)).catch(() => {});
  await writeFile(join(dir, 'summary.json'), `${JSON.stringify(detail, null, 2)}\n`, 'utf8').catch(() => {}); await rm(info.root, { recursive: true, force: true }).catch(() => {});
  return dir;
}
const assertConflict = (imported) => { if (imported.ok !== false || imported.code !== 'conflict') throw new Error(`expected conflict: ${JSON.stringify(imported)}`); };
const externalWriter = (info, args) => spawnTracked(info, join(raceDir, 'external-writer.mjs'), [info.ctx.hostRoot, info.profileDir, info.homePatchPath, info.patchFile, ...args, info.markerDir]);
async function externalLockScenario(ctx, { name, serverName, disabled = false, replace = false, field, value, check }) {
  const info = await setup(ctx, name); const rowId = `mcp-server-${serverName}`;
  try {
    const host = await startHost(info); await addSource(info, host, serverName);
    if (disabled && !(await host.rpc('manager.mcp.toggle', { serverName, enabled: false })).ok) throw new Error('toggle failed');
    await writePaddingJournal(info, 100);
    const writer = await externalWriter(info, ['edit-row', rowId, field, value]);
    const pending = host.rpc('manager.mcp.importToConnector', { serverName });
    await waitPatchRow(info, rowId);
    if (replace) await replaceSource(info, host, serverName);
    const imported = await pending; const writerResult = await writer.exited;
    if (writerResult.code !== 0) throw new Error(`writer failed: ${writerResult.stderr}`);
    assertConflict(imported); const patchText = await readPatch(info);
    const writerLog = await readFile(join(info.markerDir, 'writer-log.jsonl'), 'utf8'); if (!writerLog.includes('acquired-profile-lock') || !writerLog.includes('acquired-home-lock')) throw new Error('writer missing locks');
    if (!patchRow(info, patchText, rowId)) throw new Error('externally changed row deleted');
    if (!JSON.stringify(effectiveConfig(info, patchText, rowId)?.[field]).includes(value)) throw new Error('external value lost');
    const rowOverrides = overrides(info, patchText, rowId);
    if (disabled ? rowOverrides.some((item) => item.disabled === true) : rowOverrides.length !== 0) throw new Error('unexpected override');
    const source = (await readState(info)).mcp.find((entry) => entry.serverName === serverName);
    if (!source || (disabled && source.enabled !== false)) throw new Error('source lost or changed');
    if (check) await check(info, host);
    const servers = await coldRestart(info, { serverName, sourceEnabled: !disabled, rowId, field, value, noDisabledOverride: disabled });
    const detail = { imported, writer: writerResult.code, coldServers: servers }; return { ...detail, artifacts: await cleanup(info, { scenario: name, ...detail }) };
  } catch (error) { await cleanup(info, { scenario: name, error: String(error) }).catch(() => {}); throw error; }
}
async function secondHostScenario(ctx, { name, serverName, disabled = false, replace = false, value }) {
  const info = await setup(ctx, name); const rowId = `mcp-server-${serverName}`;
  try {
    const host = await startHost(info); await addSource(info, host, serverName);
    if (disabled && !(await host.rpc('manager.mcp.toggle', { serverName, enabled: false })).ok) throw new Error('toggle failed');
    const second = spawnTracked(info, join(raceDir, 'second-host-editor.mjs'), [ctx.hostRoot, rowId, 'args-append', value, info.markerDir]);
    await waitFor(async () => existsSync(join(info.markerDir, 'second-waiting.json')), 'second host ready', 20000);
    await writePaddingJournal(info, 100);
    const pending = host.rpc('manager.mcp.importToConnector', { serverName });
    await waitPatchRow(info, rowId);
    if (replace) await replaceSource(info, host, serverName);
    const imported = await pending; const secondResult = await second.exited;
    if (secondResult.code !== 0) throw new Error(`second host failed: ${secondResult.stderr} ${secondResult.stdout}`);
    assertConflict(imported);
    const patchText = await readPatch(info);
    if (!patchRow(info, patchText, rowId) || !JSON.stringify(effectiveConfig(info, patchText, rowId)?.args).includes(value)) throw new Error('second host row lost');
    if (disabled && overrides(info, patchText, rowId).some((item) => item.disabled === true)) throw new Error('row disabled by importer');
    const source = (await readState(info)).mcp.find((entry) => entry.serverName === serverName);
    if (!source || (disabled && source.enabled !== false)) throw new Error('source lost or changed');
    const servers = await coldRestart(info, { serverName, sourceEnabled: !disabled, rowId, field: 'args', value, noDisabledOverride: disabled });
    const detail = { imported, secondHost: secondResult.code, coldServers: servers }; return { ...detail, artifacts: await cleanup(info, { scenario: name, ...detail }) };
  } catch (error) { await cleanup(info, { scenario: name, error: String(error) }).catch(() => {}); throw error; }
}
const scenarios = {
  async smoke(ctx) {
    const info = await setup(ctx, 'smoke');
    try {
      const host = await startHost(info);
      const state0 = await host.rpc('manager.state.get');
      if (!state0.ok || state0.value.groups.length || state0.value.mcp.length) throw new Error('unexpected state');
      if (!(await host.rpc('manager.groups.create', { name: 'W5 Smoke' })).ok) throw new Error('group create failed');
      await addSource(info, host, 'smoke');
      if (!(await host.rpc('manager.mcp.importToConnector', { serverName: 'smoke' })).ok) throw new Error('smoke import failed');
      if ((await readState(info)).mcp.length !== 0) throw new Error('smoke source not removed');
      await waitPatchRow(info, 'mcp-server-smoke');
      await stopHost(host);
      run(process.execPath, [join(info.profileDir, 'node_modules', 'dsh-skills-mcp-group-manager', 'scripts', 'cleanup.mjs')], info.env, info.root, 30000);
      if (existsSync(join(info.dshHome ?? join(info.root, 'dsh-home'), 'mcp-skill-manager'))) throw new Error('cleanup left state');
      run(process.execPath, [info.dshBin, 'plugin', '--profile', 'web', 'remove', 'dsh-skills-mcp-group-manager'], info.env, info.root);
      if ((await readFile(join(info.profileDir, 'package.json'), 'utf8')).includes('dsh-skills-mcp-group-manager')) throw new Error('plugin still listed');
      const after = await startHost(info);
      let routeStatus;
      try {
        const response = await fetch(`${after.origin}/plugins/dsh-skills-mcp-group-manager/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', origin: after.origin, cookie: after.cookie }, body: JSON.stringify({ method: 'manager.state.get', args: {} }) });
        routeStatus = response.status;
        if (![404, 405].includes(routeStatus)) throw new Error(`removed route answered ${routeStatus}`);
      } finally { await stopHost(after); }
      const detail = { version: ctx.version, cleanupRemoved: true, routeStatus };
      return { ...detail, artifacts: await cleanup(info, { scenario: 'smoke', ...detail }) };
    } catch (error) { await cleanup(info, { scenario: 'smoke', error: String(error) }).catch(() => {}); throw error; }
  },
  enabledCwdExternalLock: (ctx) => externalLockScenario(ctx, { name: 'enabledCwdExternalLock', serverName: 'race1', field: 'cwd', value: join('/var/tmp', `external-cwd-${stamp}`) }),
  async sourceAba(ctx) {
    const info = await setup(ctx, 'sourceAba'); const serverName = 'race12'; const rowId = `mcp-server-${serverName}`;
    try {
      const host = await startHost(info); await addSource(info, host, serverName);
      const initial = (await readState(info)).mcp.find((entry) => entry.serverName === serverName)?.instanceId;
      await writePaddingJournal(info, 100);
      const pending = host.rpc('manager.mcp.importToConnector', { serverName });
      await waitPatchRow(info, rowId); await replaceSource(info, host, serverName);
      const imported = await pending; assertConflict(imported);
      const source = (await readState(info)).mcp.find((entry) => entry.serverName === serverName);
      if (!source || source.instanceId === initial) throw new Error('replacement source lost');
      await waitFor(async () => { const l = await host.rpc('manager.mcp.list'); return l.ok && l.value.servers.some((s) => s.serverName === serverName && s.live); }, 'replacement source live', 15000);
      const servers = await coldRestart(info, { serverName, sourceEnabled: true });
      if (patchRow(info, await readPatch(info), rowId)) throw new Error('ABA official row was not rolled back');
      const detail = { imported, coldServers: servers }; return { ...detail, artifacts: await cleanup(info, { scenario: 'sourceAba', ...detail }) };
    } catch (error) { await cleanup(info, { scenario: 'sourceAba', error: String(error) }).catch(() => {}); throw error; }
  },
  enabledArgsSecondHost: (ctx) => secondHostScenario(ctx, { name: 'enabledArgsSecondHost', serverName: 'race2', value: 'second-host-args', replace: true }),
  disabledExternalLock: (ctx) => externalLockScenario(ctx, { name: 'disabledExternalLock', serverName: 'race5', disabled: true, field: 'cwd', value: join('/var/tmp', `external-disabled-cwd-${stamp}`) }),
  disabledSecondHost: (ctx) => secondHostScenario(ctx, { name: 'disabledSecondHost', serverName: 'race6', disabled: true, value: 'second-host-disabled' }),
  async preexistingRows(ctx) {
    const info = await setup(ctx, 'preexistingRows', async (i) => {
      const doc = i.yaml.parseDocument(i.basePatch, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (s) => s }] });
      doc.add(doc.createNode({ insert: [{ id: 'mcp-server-race9', name: '@deepseek-ai/dsh-mcp-manager/server', config: descriptor(i, 'race9') }] }));
      doc.add(doc.createNode({ id: 'mcp-server-race9', disabled: true }));
      return String(doc);
    });
    try {
      const host = await startHost(info);
      await addSource(info, host, 'race9');
      const before = await readPatch(info);
      assertConflict(await host.rpc('manager.mcp.importToConnector', { serverName: 'race9' }));
      if (await readPatch(info) !== before) throw new Error('pre-existing reject changed patch');
      if ((await readState(info)).mcp.length !== 1 || !(await host.rpc('manager.mcp.list')).value.servers.some((s) => s.serverName === 'race9' && s.live)) throw new Error('source or mount lost');
      const addRow = await externalWriter(info, ['add-row', 'mcp-server-race9b', 'config', JSON.stringify(descriptor(info, 'race9b'))]);
      await writeFile(join(info.markerDir, 'add-go'), `${process.pid}\n`, 'utf8');
      if ((await addRow.exited).code !== 0) throw new Error('external add-row failed');
      await waitPatchRow(info, 'mcp-server-race9b');
      await addSource(info, host, 'race9b');
      const before2 = await readPatch(info);
      assertConflict(await host.rpc('manager.mcp.importToConnector', { serverName: 'race9b' }));
      if (await readPatch(info) !== before2 || (await readState(info)).mcp.length !== 2) throw new Error('stale-loader reject changed state');
      const servers = await coldRestart(info, { rowId: 'mcp-server-race9', field: 'command', value: process.execPath });
      if (!patchRow(info, await readPatch(info), 'mcp-server-race9b')) throw new Error('second row missing');
      const detail = { coldServers: servers };
      return { ...detail, artifacts: await cleanup(info, { scenario: 'preexistingRows', ...detail }) };
    } catch (error) { await cleanup(info, { scenario: 'preexistingRows', error: String(error) }).catch(() => {}); throw error; }
  },
};
const beforeRealDsh = await snapshotRealDsh();
await mkdir(join(evidenceRoot, 'host-race'), { recursive: true });
const packDir = await mkdtemp(join('/var/tmp', 'w5-v2-pack-'));
const tgz = join(packDir, run('npm', ['pack', '--silent', '--pack-destination', packDir], process.env, repoRoot, 60000).stdout.trim().split(/\r?\n/).at(-1));
await copyFile(tgz, join(evidenceRoot, `plugin-${stamp}.tgz`));
const summary = { stamp, tgz, hosts: [], results: [] };
let failed = false;
for (const hostSpec of hosts) {
  const version = JSON.parse(await readFile(join(hostSpec.root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version;
  summary.hosts.push({ label: hostSpec.label, root: hostSpec.root, version });
  const ctx = { label: hostSpec.label, hostRoot: hostSpec.root, version, tgz };
  for (const [name, scenario] of Object.entries(scenarios)) {
    if (only !== undefined && only !== name) continue;
    const started = Date.now();
    try {
      const detail = await scenario(ctx);
      summary.results.push({ label: ctx.label, version, scenario: name, status: 'passed', ms: Date.now() - started, detail });
      console.log(`PASS [${ctx.label} ${version}] ${name} (${Date.now() - started}ms)`);
    } catch (error) {
      failed = true;
      summary.results.push({ label: ctx.label, version, scenario: name, status: 'failed', ms: Date.now() - started, error: error?.stack ?? String(error) });
      console.error(`FAIL [${ctx.label} ${version}] ${name}: ${error?.message ?? error}`);
    }
  }
}
summary.realDshUntouched = JSON.stringify(beforeRealDsh) === JSON.stringify(await snapshotRealDsh());
if (!summary.realDshUntouched) failed = true;
await writeFile(join(evidenceRoot, `host-race-${stamp}.json`), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
console.log(`evidence: ${join(evidenceRoot, `host-race-${stamp}.json`)}`);
console.log(`real ~/.dsh untouched: ${summary.realDshUntouched}`);
await rm(packDir, { recursive: true, force: true });
if (failed) process.exitCode = 1;
