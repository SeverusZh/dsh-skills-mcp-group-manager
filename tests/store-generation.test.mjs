/**
 * Cross-generation persistence coordination tests for lib/store.js.
 * Uses temporary DSH_HOME directories; never touches the developer home.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStateStore } from '../lib/store.js';

const BASE = {
  groups: [{ id: 'base', name: 'Base', enabled: true, skills: ['skill-a'] }],
  sessions: {},
  mcp: [],
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function writeInitial(home, state) {
  await mkdir(join(home, 'mcp-skill-manager'), { recursive: true });
  await writeFile(join(home, 'mcp-skill-manager', 'state.json'), JSON.stringify(state, null, 2), 'utf8');
}

test('store: old in-flight and queued commits reject stale and leave the new generation state', async () => {
  const home = await mkdtemp(join(tmpdir(), 'msm-store-gen-'));
  try {
    await writeInitial(home, BASE);
    const errors = [];
    const logger = { warn() {}, error(message) { errors.push(String(message)); } };
    const oldStore = createStateStore({ dshHome: home, logger });
    oldStore.loadSync();

    const mutatorStarted = deferred();
    const releaseMutator = deferred();
    const oldInFlight = oldStore.mutate(async (state) => {
      mutatorStarted.resolve();
      await releaseMutator.promise;
      return {
        nextState: { ...state, groups: [...state.groups, { id: 'old-inflight', name: 'Old', enabled: true, skills: [] }] },
        value: 'old-inflight',
      };
    });
    await mutatorStarted.promise;
    const oldQueued = oldStore.update({
      groups: [...oldStore.get().groups, { id: 'old-queued', name: 'Old queued', enabled: true, skills: [] }],
    });

    const newStore = createStateStore({ dshHome: home, logger });
    newStore.claimGeneration();
    newStore.loadSync();
    const newWrite = newStore.mutate((state) => ({
      nextState: {
        ...state,
        groups: [...state.groups, { id: 'new-C', name: 'C', enabled: true, skills: ['skill-c'] }],
        sessions: { 'session-a': { enabledGroupIds: ['new-C'] } },
      },
      value: 'C',
    }));

    await new Promise((resolve) => setImmediate(resolve));
    releaseMutator.resolve();
    await assert.rejects(oldInFlight, (error) => error.code === 'stale-generation');
    await assert.rejects(oldQueued, (error) => error.code === 'stale-generation');
    const result = await newWrite;
    assert.equal(result.changed, true);
    assert.equal(result.value, 'C');
    assert.equal(errors.length, 0, 'stale abort is not reported as a disk write failure');

    const persisted = JSON.parse(await readFile(join(home, 'mcp-skill-manager', 'state.json'), 'utf8'));
    assert.deepEqual(persisted.groups.map((group) => group.id), ['base', 'new-C']);
    assert.deepEqual(persisted.sessions, { 'session-a': { enabledGroupIds: ['new-C'] } });
    assert.deepEqual(newStore.get().groups.map((group) => group.id), ['base', 'new-C']);

    const oldUpdate = oldStore.update({ groups: [] });
    await assert.rejects(oldUpdate, (error) => error.code === 'stale-generation');
    const afterOld = JSON.parse(await readFile(join(home, 'mcp-skill-manager', 'state.json'), 'utf8'));
    assert.deepEqual(afterOld.groups.map((group) => group.id), ['base', 'new-C']);
  } finally {
    await chmod(join(home, 'mcp-skill-manager'), 0o700).catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});

test('store: write failure rejects visibly, keeps memory and disk state, and recovers', async () => {
  const home = await mkdtemp(join(tmpdir(), 'msm-store-fail-'));
  const dir = join(home, 'mcp-skill-manager');
  try {
    await writeInitial(home, BASE);
    const errors = [];
    const logger = { warn() {}, error(message) { errors.push(String(message)); } };
    const store = createStateStore({ dshHome: home, logger });
    store.loadSync();
    await chmod(dir, 0o500);

    await assert.rejects(
      store.mutate((state) => ({
        nextState: { ...state, groups: [...state.groups, { id: 'lost', name: 'Lost', enabled: true, skills: [] }] },
        value: 'lost',
      })),
      (error) => error.code === 'write-failed' && error.message.includes('failed to persist plugin state'),
    );
    assert.ok(errors.some((entry) => entry.includes('state write failed')), 'write failure is logged');
    assert.deepEqual(store.get().groups.map((group) => group.id), ['base'], 'in-memory state keeps the previous commit');
    const onDisk = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(onDisk.groups.map((group) => group.id), ['base'], 'existing file stays intact');

    await chmod(dir, 0o700);
    const recovered = await store.mutate((state) => ({
      nextState: { ...state, groups: [...state.groups, { id: 'after', name: 'After', enabled: true, skills: [] }] },
      value: 'after',
    }));
    assert.equal(recovered.changed, true);
    const after = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(after.groups.map((group) => group.id), ['base', 'after']);
  } finally {
    await chmod(dir, 0o700).catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});

test('store: generation retired right after rename keeps the committed disk and memory state', async () => {
  const home = await mkdtemp(join(tmpdir(), 'msm-store-rename-'));
  const file = join(home, 'mcp-skill-manager', 'state.json');
  const originalRename = fsp.rename;
  try {
    await writeInitial(home, {
      ...BASE,
      mcp: [{ serverName: 'srv', transport: 'stdio', command: 'cmd', args: [], env: {}, enabled: true, addedByUser: true }],
    });
    const logger = { warn() {}, error() {} };
    const oldStore = createStateStore({ dshHome: home, logger });
    oldStore.loadSync();
    fsp.rename = async (from, to) => {
      const result = await originalRename(from, to);
      if (String(to) === String(file)) oldStore.deactivate('plugin generation was unloaded before the operation completed');
      return result;
    };
    syncBuiltinESMExports();
    const result = await oldStore.mutate((state) => ({
      nextState: { ...state, mcp: [] },
      value: { serverName: 'srv' },
    }));
    assert.equal(result.changed, true);
    assert.equal(result.stale, true, 'a retired generation reports the committed result instead of rejecting');
    const onDisk = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(onDisk.mcp, [], 'the rename commit stays on disk');
    assert.deepEqual(oldStore.get().mcp, [], 'the shared coordinator state tracks the committed state');
    assert.deepEqual(result.state.mcp, []);
    await assert.rejects(oldStore.mutate(() => ({ nextState: { ...BASE, mcp: [] } })), (error) => error.code === 'stale-generation');
    fsp.rename = originalRename;
    syncBuiltinESMExports();
    const newStore = createStateStore({ dshHome: home, logger });
    newStore.claimGeneration();
    const loaded = newStore.loadSync();
    assert.deepEqual(loaded.mcp, [], 'the next generation loads the committed state');
  } finally {
    fsp.rename = originalRename;
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  }
});

test('store: corrupt state starts empty with a warning and the next commit replaces it atomically', async () => {
  const home = await mkdtemp(join(tmpdir(), 'msm-store-corrupt-'));
  const dir = join(home, 'mcp-skill-manager');
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'state.json'), '{not json', 'utf8');
    const warnings = [];
    const store = createStateStore({ dshHome: home, logger: { warn(m) { warnings.push(String(m)); }, error() {} } });
    const loaded = store.loadSync();
    assert.deepEqual(loaded, { groups: [], mcp: [], sessions: {} });
    assert.ok(warnings.some((entry) => entry.includes('state file unreadable')));
    await store.mutate(() => ({ nextState: { groups: [{ id: 'g', name: 'G', enabled: true, skills: [] }], mcp: [], sessions: {} } }));
    const raw = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(raw.groups.map((group) => group.id), ['g']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
