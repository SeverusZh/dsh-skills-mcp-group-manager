/**
 * Child-process external writer for the fast dual-process lock test.
 *
 * Holds the profile package.json lock and home patch lock while waiting for
 * the parent's release marker, then edits the file-backed patch document and
 * releases both locks. It never imports or patches host/plugin methods.
 */
import { readFile, writeFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { withHostLocks } from './file-editor.mjs';
const [profileDir, homePatchPath, patchFile, rowId, markerDir, suffix] = process.argv.slice(2);
const marker = (n) => join(markerDir, n);
await withHostLocks(profileDir, homePatchPath, 8000, async () => {
  await writeFile(marker('locked'), `${process.pid}\n`, 'utf8');
  for (let i = 0; i < 400 && !existsSync(marker('release')); i += 1) await delay(5);
  await delay(180);
  const document = JSON.parse(await readFile(patchFile, 'utf8'));
  const row = document.rows.find((item) => item.id === rowId);
  if (!row) throw new Error(`missing row ${rowId}`);
  row.config = { ...row.config, args: [...(row.config.args ?? []), suffix] };
  const tmp = `${patchFile}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(document, null, 2)}\n`, 'utf8'); await rename(tmp, patchFile);
  await writeFile(marker('written'), `${process.pid}\n`, 'utf8');
});
