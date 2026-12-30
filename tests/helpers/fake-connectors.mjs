/** Fake official Connectors service backed by the in-memory ConfigEditor. */
import { createFakeEditor, rowsFromEditor, SERVER_ROW } from './fake-editor.mjs';
const clone = (value) => JSON.parse(JSON.stringify(value));
export function connectorRawFromDraft(draft) {
  const ref = (f) => `MCP_${draft.name}_${f}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  const mapRows = (rows, kind) => Object.fromEntries((rows ?? []).map((row) => [String(row.key).trim(), row.secret ? `\${credential:${row.ref ?? ref(`${kind}_${String(row.key).trim()}`)}}` : String(row.value ?? '')]));
  if (draft.transport === 'stdio') {
    const raw = { serverName: draft.name, transport: 'stdio', command: String(draft.command ?? '').trim(), args: (draft.args ?? []).map((a) => String(a).trim()).filter((a) => a !== ''), env: mapRows(draft.env, 'ENV') };
    const cwd = String(draft.cwd ?? '').trim(); if (cwd !== '') raw.cwd = cwd; return raw;
  }
  return { serverName: draft.name, transport: 'streamable-http', url: String(draft.url ?? '').trim(), headers: mapRows(draft.headers, 'HEADER') };
}
export function createFakeConnectors(options = {}) {
  const events = options.events ?? []; const scripted = Array.isArray(options.lists); const lists = options.lists ?? [];
  const calls = { watch: [], save: [], setEnabled: [], remove: [] };
  const seedRows = []; const seedOverrides = [];
  if (options.editor === undefined) {
    for (const row of options.servers ?? []) {
      if (row?.raw === undefined) continue;
      seedRows.push({ id: row.id, name: SERVER_ROW, config: clone(row.raw) });
      if (row.state === 'off') seedOverrides.push({ id: row.id, disabled: true });
    }
  }
  const editor = options.editor ?? createFakeEditor({ rows: seedRows, overrides: seedOverrides });
  let listIndex = 0; let revision = 1;
  const connectors = {
    editor,
    async *watchServers(signal) {
      calls.watch.push({ signal });
      if (scripted) { const next = lists[Math.min(listIndex, lists.length - 1)]; listIndex += 1; if (next instanceof Error) throw next; yield next; return; }
      yield { available: true, revision: `rev-${revision}`, servers: clone(rowsFromEditor(editor)) };
    },
    async saveServer(draft, rev) {
      events.push('saveServer'); calls.save.push({ draft, revision: rev });
      if (options.beforeSave) await options.beforeSave(draft);
      const write = async () => {
        if (rowsFromEditor(editor).some((row) => row.id === `mcp-server-${draft.name}` || row.name === draft.name)) throw Object.assign(new Error('the server cannot be saved: name-taken'), { code: 'connectors/refused' });
        try { await editor.insert({ id: `mcp-server-${draft.name}`, name: SERVER_ROW, config: connectorRawFromDraft(draft) }); }
        catch (error) { throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: 'connectors/refused' }); }
        revision += 1;
      };
      if (options.saveWriteThenError) { await write(); if (options.afterSaveWrite) await options.afterSaveWrite(draft); throw options.saveError ?? new Error('save failed after writing'); }
      if (options.saveError) throw options.saveError;
      if (!scripted) { await write(); if (options.afterSaveWrite) await options.afterSaveWrite(draft); }
    },
    async setServerEnabled(id, enabled, rev) { calls.setEnabled.push({ id, enabled, revision: rev }); throw new Error('connectors.setServerEnabled fallback must not be called'); },
    async removeServer(id, rev) { calls.remove.push({ id, revision: rev }); throw new Error('connectors.removeServer fallback must not be called'); },
  };
  return { connectors, editor, calls, get servers() { return clone(rowsFromEditor(editor)); } };
}
