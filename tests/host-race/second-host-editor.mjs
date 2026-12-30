/** Real second DSH profile host editing a connector row through ConfigEditor.editRow. */
import { writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const [hostRoot, rowId, field, value, markerDir] = process.argv.slice(2);
const t0 = Date.now();
const marker = (name) => join(markerDir, name);
const log = (event, data = {}) => writeFile(marker(`second-${event}.json`), `${JSON.stringify({ pid: process.pid, event, t: Date.now(), ...data })}\n`, 'utf8');
const { runProfile } = await import(`${hostRoot}/node_modules/@deepseek-ai/dsh/lib/profile-boot.js`);
const { loadLayeredEnv, readProfilePatches } = await import(`${hostRoot}/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`);
const app = await runProfile({ profile: 'web', environment: loadLayeredEnv('dsh'), patchFiles: [], args: ['--no-open', '--host', '127.0.0.1', '--port', '0'] });
try {
  const ctx = app.ctx; let editor;
  for (let i = 0; i < 300 && editor === undefined; i += 1) { editor = ctx.get('configEditor'); if (editor === undefined) await delay(20); }
  if (editor === undefined) throw new Error('configEditor unavailable');
  const profileContext = ctx.get('profileContext'); const profileDir = profileContext?.dir;
  const patchPath = profileContext?.patchPath ?? join(profileDir, 'cordis.patch.yml');
  const lockPath = join(profileDir, 'package.json.lock');
  await log('booted', { rowId, bootMs: Date.now() - t0 }); await log('waiting', { rowId });
  let visible = false;
  for (let i = 0; i < 30000 && !visible; i += 1) {
    try { visible = (await readFile(patchPath, 'utf8')).includes(`id: ${rowId}`); } catch { visible = false; }
    if (!visible) await delay(2);
  }
  if (!visible) throw new Error(`row ${rowId} never appeared`);
  await log('row-visible', { rowId });
  while (existsSync(lockPath)) await delay(1);
  await log('lock-free', { rowId });
  await editor.exclusive(async () => editor.reconcile(readProfilePatches('dsh', profileContext)));
  const entry = editor.entries().find((item) => item.options.id === rowId);
  if (entry === undefined) throw new Error(`row ${rowId} missing after reconcile`);
  await log('editing', { before: entry.options.config });
  await editor.editRow(entry, (current) => (field === 'args-append' ? { ...current, args: [...(current.args ?? []), value] } : { ...current, [field]: value }));
  if (!(await readFile(patchPath, 'utf8')).includes(value)) throw new Error('second host patch missing value');
  await log('done', {}); process.exitCode = 0;
} catch (error) {
  await log('error', { message: error instanceof Error ? error.message : String(error) }); process.exitCode = 1;
} finally { await app.shutdown.shutdown(process.exitCode ?? 0); }
