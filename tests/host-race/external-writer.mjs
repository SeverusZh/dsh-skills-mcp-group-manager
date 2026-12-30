/** Independent process editing the profile patch YAML under the host's two lock files. */
import { open, readFile, unlink, writeFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
const [hostRoot, profileDir, homePatchPath, patchFile, mode, rowId, field, value, markerDir] = process.argv.slice(2);
const { parseDocument, parse } = await import(`${hostRoot}/node_modules/yaml/dist/index.js`);
const marker = (name) => join(markerDir, name);
const log = (event, data = {}) => writeFile(marker('writer-log.jsonl'), `${JSON.stringify({ t: Date.now(), pid: process.pid, event, ...data })}\n`, { flag: 'a' });
async function acquire(path, timeout = 15000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      const handle = await open(path, 'wx', 0o600);
      await handle.writeFile(`${process.pid}\n`, 'utf8'); await handle.close(); return;
    } catch (error) {
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error;
      if (Date.now() >= deadline) throw new Error(`lock timeout ${path}`);
      await delay(1);
    }
  }
}
async function withLocks(run) {
  const profileLock = join(profileDir, 'package.json.lock'); const homeLock = `${homePatchPath}.lock`;
  await acquire(profileLock); await log('acquired-profile-lock');
  try {
    await acquire(homeLock); await log('acquired-home-lock');
    try { return await run(); } finally { await unlink(homeLock).catch(() => {}); }
  } finally { await unlink(profileLock).catch(() => {}); await log('released-locks'); }
}
async function writePatch(text) {
  const tmp = `${patchFile}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 }); await rename(tmp, patchFile);
}
async function editRow() {
  const document = parseDocument(await readFile(patchFile, 'utf8'), { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (s) => s }] });
  let edited = false;
  for (const item of document.contents.items) {
    const insert = item?.get?.('insert');
    if (!insert || !Array.isArray(insert.items)) continue;
    for (const row of insert.items) {
      if (row?.get?.('id') !== rowId) continue;
      const config = row.get('config');
      if (field === 'args-append') {
        const args = config.get('args');
        const next = Array.isArray(args?.items) ? args.items.map((node) => node.value ?? node) : [];
        config.set('args', [...next, value]);
      } else config.set(field, value);
      edited = true;
    }
  }
  if (!edited) throw new Error(`row ${rowId} missing`);
  const text = String(document);
  await writePatch(text);
  if (!JSON.stringify(parse(text)).includes(value)) throw new Error('written patch verification failed');
  await log('edited', { rowId, field, value });
}
try {
  if (mode === 'edit-row' || mode === 'edit-row-unlocked') {
    let visible = false;
    for (let i = 0; i < 4000 && !visible; i += 1) {
      try { visible = parse(await readFile(patchFile, 'utf8')).some((item) => Array.isArray(item?.insert) && item.insert.some((row) => row?.id === rowId)); } catch { visible = false; }
      if (!visible) await delay(2);
    }
    if (!visible) throw new Error(`row ${rowId} never appeared`);
    await log('row-visible', { rowId });
    if (mode === 'edit-row-unlocked') { await delay(120); await editRow(); } else await withLocks(editRow);
  } else if (mode === 'add-row') {
    for (let i = 0; i < 1500 && !existsSync(marker('add-go')); i += 1) await delay(5);
    if (!existsSync(marker('add-go'))) throw new Error('add-go marker missing');
    await withLocks(async () => {
      const document = parseDocument(await readFile(patchFile, 'utf8'), { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (s) => s }] });
      document.add(document.createNode({ insert: [{ id: rowId, name: '@deepseek-ai/dsh-mcp-manager/server', config: parse(value) }] }));
      document.add(document.createNode({ id: rowId, disabled: true }));
      await writePatch(String(document)); await log('added', { rowId });
    });
  } else throw new Error(`unknown mode ${mode}`);
  await writeFile(marker('writer-done'), `${process.pid}\n`, 'utf8');
} catch (error) {
  await log('error', { message: error instanceof Error ? error.message : String(error) }).catch(() => {});
  await writeFile(marker('writer-done'), 'failed\n', 'utf8').catch(() => {});
  process.exitCode = 1;
}
