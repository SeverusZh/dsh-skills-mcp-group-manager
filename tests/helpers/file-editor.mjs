/** File-backed fake ConfigEditor wrapper using the host's two lock files. */
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createFakeEditor } from './fake-editor.mjs';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function acquire(path, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { const h = await open(path, 'wx', 0o600); await h.writeFile(`${process.pid}\n`, 'utf8'); await h.close(); return; }
    catch (error) {
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error;
      if (Date.now() >= deadline) throw Object.assign(new Error(`lock timeout ${path}`), { code: 'FILE_LOCK_TIMEOUT' });
      await sleep(4);
    }
  }
}
export async function withHostLocks(profileDir, homePatchPath, waitMs, run) {
  const profileLock = join(profileDir, 'package.json.lock'); const homeLock = `${homePatchPath}.lock`;
  await mkdir(dirname(profileLock), { recursive: true }); await mkdir(dirname(homeLock), { recursive: true });
  await acquire(profileLock, waitMs);
  try { await acquire(homeLock, waitMs); try { return await run(); } finally { await unlink(homeLock).catch(() => {}); } }
  finally { await unlink(profileLock).catch(() => {}); }
}
export function createFileEditor({ file, profileDir, homePatchPath, waitMs = 8000, options = {} }) {
  const base = createFakeEditor(options);
  const load = async () => {
    try { const p = JSON.parse(await readFile(file, 'utf8')); base.debug.replaceState({ rows: p.rows ?? [], overrides: p.overrides ?? [] }); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; base.debug.replaceState({ rows: [], overrides: [] }); }
  };
  const save = async () => {
    const s = base.debug.state(); await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ rows: s.rows, overrides: s.overrides }, null, 2)}\n`, 'utf8'); await rename(tmp, file);
  };
  return {
    entries: () => base.entries(), configuration: () => base.configuration(),
    synchronize: (entry) => base.synchronize(entry), commit: (b, e, r) => base.commit(b, e, r),
    exclusive: (run) => withHostLocks(profileDir, homePatchPath, waitMs, () => load().then(() => base.exclusive(run)).finally(save)),
    insert: (row) => withHostLocks(profileDir, homePatchPath, waitMs, () => load().then(() => base.insert(row)).finally(save)),
    debug: base.debug,
  };
}
