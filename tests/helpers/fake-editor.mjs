/** In-memory ConfigEditor fixture preserving host Loader staleness and YAML node shape. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
export const SERVER_ROW = '@deepseek-ai/dsh-mcp-manager/server';
const TYPE = Symbol.for('yaml.node.type');
const MAP = Symbol.for('yaml.map');
const SEQ = Symbol.for('yaml.seq');
const SCALAR = Symbol.for('yaml.scalar');
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
class Scalar {
  constructor(value) { this.value = value; Object.defineProperty(this, TYPE, { value: SCALAR }); }
  toJSON() { return this.value; }
}
class Seq {
  constructor(items = []) { this.items = items; Object.defineProperty(this, TYPE, { value: SEQ }); }
  toJSON() { return this.items.map((item) => item.toJSON()); }
}
class MapNode {
  constructor(entries = []) { this.items = entries.map(([key, value]) => ({ key: new Scalar(key), value: toNode(value) })); Object.defineProperty(this, TYPE, { value: MAP }); }
  get(key) { const pair = this.items.find((item) => item.key.value === key); return pair === undefined ? undefined : (pair.value instanceof Scalar ? pair.value.value : pair.value); }
  has(key) { return this.items.some((item) => item.key.value === key); }
  toJSON() { return Object.fromEntries(this.items.map((pair) => [String(pair.key.value), pair.value.toJSON()])); }
}
function toNode(value) {
  if (value instanceof MapNode || value instanceof Seq || value instanceof Scalar) return value;
  if (Array.isArray(value)) return new Seq(value.map(toNode));
  if (value && typeof value === 'object') return new MapNode(Object.entries(value).map(([key, item]) => [key, toNode(item)]));
  return new Scalar(value);
}
class Document {
  constructor(rows, overrides) {
    this.contents = new Seq([]);
    if (rows.length > 0) this.contents.items.push(new MapNode([['insert', new Seq(rows.map((row) => toNode({ id: row.id, name: row.name, config: row.config })))]]));
    for (const override of overrides) this.contents.items.push(toNode(override));
  }
  createNode(value) { return toNode(value); }
  add(node) { this.contents.items.push(toNode(node)); }
}
function serialize(document, tokens) {
  const rows = [];
  const overrides = [];
  for (const item of document.contents.items) {
    const plain = item.toJSON();
    if (Array.isArray(plain?.insert)) {
      for (const row of plain.insert) rows.push({ id: row.id, name: row.name, config: clone(row.config), token: tokens.get(row.id) ?? randomUUID() });
    } else if (plain && typeof plain === 'object') overrides.push(clone(plain));
  }
  return { rows, overrides };
}
export function createFakeEditor(options = {}) {
  const state = {
    rows: (options.rows ?? []).map((row) => ({ id: row.id, name: row.name ?? SERVER_ROW, config: clone(row.config), token: randomUUID() })),
    overrides: clone(options.overrides ?? []),
  };
  const entries = new Map();
  const anchor = options.anchor === false ? undefined : {
    options: { id: 'fake-anchor', name: '@deepseek-ai/dsh-fake-anchor', config: {} },
    disabled: false, fiber: { state: 2, async await() {} },
  };
  const lock = new AsyncLocalStorage();
  let tail = Promise.resolve();
  const counters = { exclusive: 0, synchronize: 0, commit: 0, configuration: 0 };
  const lastOverride = (id, field) => [...state.overrides].reverse().find((item) => item?.id === id && Object.hasOwn(item, field));
  const snapshot = () => ({ rows: state.rows.map((row) => ({ ...row, config: clone(row.config) })), overrides: clone(state.overrides) });
  function reconcile() {
    const byId = new Map(state.rows.map((row) => [row.id, row]));
    for (const id of [...entries.keys()]) if (!byId.has(id)) entries.delete(id);
    for (const row of state.rows) {
      const configOverride = lastOverride(row.id, 'config');
      const disabledOverride = lastOverride(row.id, 'disabled');
      const config = clone(configOverride === undefined ? row.config : configOverride.config);
      const disabled = typeof disabledOverride?.disabled === 'boolean' ? disabledOverride.disabled : false;
      let entry = entries.get(row.id);
      if (entry === undefined || entry._token !== row.token) {
        entry = { options: { id: row.id, name: row.name, config }, disabled, fiber: { state: 2, async await() {} }, _token: row.token };
        entries.set(row.id, entry);
      } else {
        entry.options.name = row.name;
        entry.options.config = config;
        entry.disabled = disabled;
        if (entry.fiber === undefined) entry.fiber = { state: 2, async await() {} };
      }
    }
  }
  async function synchronize(entry) {
    counters.synchronize += 1;
    if (!editor.entries().includes(entry)) throw new Error('Configuration entry is no longer available');
    if (options.beforeSynchronize) await options.beforeSynchronize(editor, entry, counters.synchronize);
    reconcile();
    if (!editor.entries().includes(entry)) throw new Error('Configuration entry changed during reload');
    return snapshot();
  }
  async function commit(_beforePatches, _expected, rewrite) {
    counters.commit += 1;
    if (options.beforeCommitRead) await options.beforeCommitRead(editor, counters.commit);
    const document = new Document(state.rows, state.overrides);
    rewrite(document, document.contents);
    const next = serialize(document, new Map(state.rows.map((row) => [row.id, row.token])));
    const previous = snapshot();
    state.rows = next.rows;
    state.overrides = next.overrides;
    try { reconcile(); } catch (error) { state.rows = previous.rows; state.overrides = previous.overrides; reconcile(); throw error; }
    if (options.afterCommitWrite) await options.afterCommitWrite(editor, counters.commit);
    if (options.onPersist) await options.onPersist(snapshot());
  }
  async function exclusive(run, internal = false) {
    if (lock.getStore() === true) throw new Error('fake editor exclusive lock is not re-entrant');
    const callIndex = internal ? undefined : counters.exclusive + 1;
    if (!internal) counters.exclusive = callIndex;
    if (!internal && options.beforeExclusive) await options.beforeExclusive(editor, callIndex);
    const previous = tail; let release; tail = new Promise((resolve) => { release = resolve; });
    await previous; try { return await lock.run(true, run); } finally { release(); }
  }
  async function insert(row) {
    await exclusive(async () => {
      reconcile();
      if (state.rows.some((item) => item.id === row.id) || [...entries.values()].some((entry) => entry.options.id === row.id)) throw new Error(`Configuration entry "${row.id}" already exists`);
      state.rows.push({ id: row.id, name: row.name, config: clone(row.config), token: randomUUID() });
      reconcile();
      if (options.onPersist) await options.onPersist(snapshot());
    }, true);
  }
  const editor = {
    entries() { return [...(anchor === undefined ? [] : [anchor]), ...entries.values()]; },
    configuration() {
      counters.configuration += 1;
      const inserted = new Set(state.rows.filter((row) => row.name === SERVER_ROW).map((row) => row.id));
      return editor.entries().map((entry) => ({ entry, inherited: {}, override: clone(lastOverride(entry.options.id, 'config')?.config ?? {}), inserted: entry.options.name === SERVER_ROW && inserted.has(entry.options.id) }));
    },
    synchronize, commit, insert,
    exclusive: (run) => exclusive(run, false),
    debug: {
      counters, state: snapshot,
      rows: () => snapshot().rows,
      overrides: () => clone(state.overrides),
      externalEditConfig(id, mutator) { const row = state.rows.find((item) => item.id === id); if (!row) throw new Error(`no row ${id}`); row.config = mutator(clone(row.config)); },
      externalAddOverride(override) { state.overrides.push(clone(override)); },
      externalRemoveRow(id, { reconcile: doReconcile = false } = {}) { state.rows = state.rows.filter((item) => item.id !== id); if (doReconcile) reconcile(); },
      externalAddRow(row, { reconcile: doReconcile = false } = {}) {
        state.rows.push({ id: row.id, name: row.name ?? SERVER_ROW, config: clone(row.config), token: randomUUID() });
        if (doReconcile) reconcile();
      },
      externalReplaceRow(id, row) { state.rows = state.rows.filter((item) => item.id !== id); state.rows.push({ id: row.id ?? id, name: row.name ?? SERVER_ROW, config: clone(row.config), token: randomUUID() }); },
      externalReconcile() { reconcile(); },
      replaceState(next) { state.rows = (next.rows ?? []).map((row) => ({ id: row.id, name: row.name ?? SERVER_ROW, config: clone(row.config), token: row.token ?? randomUUID() })); state.overrides = clone(next.overrides ?? []); },
    },
  };
  reconcile();
  return editor;
}
export function rowsFromEditor(editor) {
  return editor.configuration().filter((row) => row.entry.options.name === SERVER_ROW).map((row) => {
    const { entry } = row;
    const config = entry.options.config;
    const raw = config && typeof config === 'object' && !Array.isArray(config) ? clone(config) : undefined;
    const id = entry.options.id;
    return { id, name: typeof config?.serverName === 'string' ? config.serverName : id, state: entry.disabled ? 'off' : (entry.fiber?.state === 2 ? 'on' : 'failed'), ...(raw === undefined ? {} : { raw }), inherited: !row.inserted };
  });
}
