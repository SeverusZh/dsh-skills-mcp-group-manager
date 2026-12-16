/**
 * TDD tests for the client selection logic (multi-select / select-all /
 * select-none for the skill picker and the selected-skill list).
 *
 * The logic lives in the client bundle and is exported as `__logic` so it
 * can be unit-tested without a browser. The bundle is evaluated with stubbed
 * browser globals (same harness as client.test.mjs).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

const reactStub = {
  createElement: () => ({}),
  Fragment: Symbol('Fragment'),
  useState: () => [],
  useEffect: () => {},
  useLayoutEffect: () => {},
  useCallback: (fn) => fn,
  useRef: () => ({ current: null }),
};

const primitivesStub = {
  Button: () => null,
  SegmentedControl: () => null,
  SegmentedTabs: () => null,
  Switch: () => null,
  Checkbox: () => null,
  Input: () => null,
  Modal: () => null,
  IconSettingsOutlineRegular: () => null,
  IconChevronDownOutlineRegular: () => null,
  IconCloseOutlineRegular: () => null,
  IconEditOutlineRegular: () => null,
  IconSearchOutlineRegular: () => null,
  IconPlusOutlineRegular: () => null,
  IconTrashOutlineRegular: () => null,
  useDismissOnOutsidePointer: () => {},
};

function evaluateBundle() {
  const registrations = [];
  globalThis.window = {
    __ModuleLoader__: { load: (registration) => registrations.push(registration) },
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    innerWidth: 1440,
    innerHeight: 900,
  };
  globalThis.document = {
    head: { appendChild: () => {} },
    documentElement: { lang: 'en' },
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
    querySelector: () => null,
  };
  vm.runInThisContext(code, { filename: 'lib/client.js' });
  const plugin = registrations[0].factory((specifier) => {
    if (specifier === 'react') return reactStub;
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives/client'
      || specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub;
    throw new Error(`unexpected require("${specifier}")`);
  });
  return plugin;
}

const SKILLS = [
  { name: 'alpha', description: 'A skill' },
  { name: 'beta', description: 'B skill' },
  { name: 'gamma', description: 'C skill' },
  { name: 'delta', description: 'D skill' },
];

test('__logic is exported from the bundle', () => {
  const plugin = evaluateBundle();
  assert.ok(plugin.__logic, 'bundle exports __logic');
  for (const fn of [
    'filterCandidates', 'filterMembers', 'toggleInSet', 'selectAllFiltered', 'clearAllFiltered',
    'toggleAllMembers', 'addSelectedToGroup', 'removeSelectedFromGroup',
    'normalizeOverride', 'sessionOverrideDraft', 'isSessionUnavailable', 'toggleGroupId',
    'sessionMemberKey', 'sessionSelectionDirty', 'rpcFailure',
    'isImportableMcp',
  ]) {
    assert.equal(typeof plugin.__logic[fn], 'function', `${fn} exported`);
  }
});

test('filterMembers: filters the member name list by the query', () => {
  const { filterMembers } = evaluateBundle().__logic;
  const members = ['alpha', 'beta', 'gamma'];
  assert.deepEqual(filterMembers(members, ''), members);
  assert.deepEqual(filterMembers(members, 'ALP'), ['alpha']);
  assert.deepEqual(filterMembers(members, 'et'), ['beta']);
  assert.deepEqual(filterMembers(members, 'zzz'), []);
});

test('filterCandidates: excludes members and matches the query on name or description', () => {
  const { filterCandidates } = evaluateBundle().__logic;
  const members = ['beta'];
  assert.deepEqual(filterCandidates(SKILLS, members, '').map((s) => s.name), ['alpha', 'gamma', 'delta']);
  assert.deepEqual(filterCandidates(SKILLS, members, 'ALP').map((s) => s.name), ['alpha']);
  assert.deepEqual(filterCandidates(SKILLS, members, 'c skill').map((s) => s.name), ['gamma']);
  assert.deepEqual(filterCandidates(SKILLS, members, 'zzz'), []);
});

test('toggleInSet: adds and removes names', () => {
  const { toggleInSet } = evaluateBundle().__logic;
  assert.deepEqual([...toggleInSet(new Set(), 'a')], ['a']);
  assert.deepEqual([...toggleInSet(new Set(['a']), 'a')], []);
  assert.deepEqual([...toggleInSet(new Set(['a']), 'b')].sort(), ['a', 'b']);
});

test('selectAllFiltered: unions the filtered candidates into the selection', () => {
  const { selectAllFiltered } = evaluateBundle().__logic;
  const filtered = [SKILLS[0], SKILLS[1]];
  const selected = selectAllFiltered(filtered, new Set(['gamma']));
  assert.deepEqual([...selected].sort(), ['alpha', 'beta', 'gamma']);
});

test('clearAllFiltered: removes only the filtered candidates from the selection', () => {
  const { clearAllFiltered } = evaluateBundle().__logic;
  const filtered = [SKILLS[0], SKILLS[1]];
  const selected = clearAllFiltered(filtered, new Set(['alpha', 'beta', 'gamma']));
  assert.deepEqual([...selected], ['gamma']);
});

test('toggleAllMembers: selects all when not all selected, clears when all selected', () => {
  const { toggleAllMembers } = evaluateBundle().__logic;
  const members = ['alpha', 'beta'];
  assert.deepEqual([...toggleAllMembers(members, new Set())].sort(), ['alpha', 'beta']);
  assert.deepEqual([...toggleAllMembers(members, new Set(['alpha', 'beta']))], []);
  assert.deepEqual([...toggleAllMembers(members, new Set(['alpha']))].sort(), ['alpha', 'beta']);
  assert.deepEqual([...toggleAllMembers([], new Set())], []);
});

test('addSelectedToGroup: appends selected names without duplicates', () => {
  const { addSelectedToGroup } = evaluateBundle().__logic;
  assert.deepEqual(addSelectedToGroup(['alpha'], new Set(['beta', 'alpha'])), ['alpha', 'beta']);
});

test('removeSelectedFromGroup: removes exactly the selected names', () => {
  const { removeSelectedFromGroup } = evaluateBundle().__logic;
  assert.deepEqual(removeSelectedFromGroup(['alpha', 'beta', 'gamma'], new Set(['beta'])), ['alpha', 'gamma']);
});

test('normalizeOverride: drops deleted ids, dedupes, and keeps order', () => {
  const { normalizeOverride } = evaluateBundle().__logic;
  const groups = [{ id: 'a', enabled: true }, { id: 'b', enabled: false }];
  assert.deepEqual(normalizeOverride(['b', 'gone', 'b', 'a'], groups), ['b', 'a']);
  assert.deepEqual(normalizeOverride([], groups), []);
  assert.equal(normalizeOverride(null, groups), null, 'null means inherit');
  assert.equal(normalizeOverride(undefined, groups), null);
});

test('sessionOverrideDraft: an inherited session starts from the global enabled groups', () => {
  const { sessionOverrideDraft } = evaluateBundle().__logic;
  const groups = [
    { id: 'a', enabled: true },
    { id: 'b', enabled: false },
    { id: 'c', enabled: true },
  ];
  assert.deepEqual(sessionOverrideDraft(null, groups), ['a', 'c']);
  assert.deepEqual(sessionOverrideDraft(['b'], groups), ['b']);
  assert.deepEqual(sessionOverrideDraft([], groups), []);
});

test('isSessionUnavailable: only a not-found for this session degrades to read-only', () => {
  const { isSessionUnavailable } = evaluateBundle().__logic;
  const sessionGone = Object.assign(new Error('gone'), { code: 'not-found', fields: { sessionId: 's1' } });
  assert.equal(isSessionUnavailable(sessionGone, 's1'), true);
  assert.equal(isSessionUnavailable(sessionGone, 's2'), false, 'another session rejection is not this session');
  const groupGone = Object.assign(new Error('group gone'), { code: 'not-found', fields: { groupId: 'g1' } });
  assert.equal(isSessionUnavailable(groupGone, 's1'), false, 'a missing group is not an archived session');
  assert.equal(isSessionUnavailable(Object.assign(new Error('bad'), { code: 'invalid-args' })), false);
  assert.equal(isSessionUnavailable(new Error('plain')), false);
  assert.equal(isSessionUnavailable(Object.assign(new Error('no fields'), { code: 'not-found' })), false);
  assert.equal(isSessionUnavailable(null), false);
});

test('rpcFailure: keeps the legacy message and exposes code and fields', () => {
  const { rpcFailure, isSessionUnavailable } = evaluateBundle().__logic;
  const error = rpcFailure({ ok: false, error: 'session "gone" is not live', code: 'not-found', fields: { sessionId: 'gone' } }, 'manager.session.get');
  assert.equal(error.message, 'session "gone" is not live');
  assert.equal(error.code, 'not-found');
  assert.deepEqual(error.fields, { sessionId: 'gone' });
  assert.equal(isSessionUnavailable(error, 'gone'), true, 'the degraded branch sees the host code');
  const plain = rpcFailure({ ok: false, error: 'boom' }, 'manager.state.get');
  assert.equal(plain.message, 'boom');
  assert.equal(plain.code, undefined);
});

test('toggleGroupId and sessionSelectionDirty drive the local draft', () => {
  const { toggleGroupId, sessionSelectionDirty } = evaluateBundle().__logic;
  assert.deepEqual(toggleGroupId(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(toggleGroupId(['a', 'b'], 'a'), ['b']);
  assert.equal(sessionSelectionDirty(true, ['a'], true, ['a']), false, 'inherit with no switch change is clean');
  assert.equal(sessionSelectionDirty(true, ['a'], false, ['a']), true, 'switching to override is dirty');
  assert.equal(sessionSelectionDirty(false, ['a'], false, ['a']), false);
  assert.equal(sessionSelectionDirty(false, ['a'], false, ['a', 'b']), true);
  assert.equal(sessionSelectionDirty(false, ['a', 'b'], false, ['a']), true);
  assert.equal(sessionSelectionDirty(false, [], false, []), false);
});

test('sessionMemberKey: singular only for one member', () => {
  const { sessionMemberKey } = evaluateBundle().__logic;
  assert.equal(sessionMemberKey(0), 'session.members');
  assert.equal(sessionMemberKey(1), 'session.member');
  assert.equal(sessionMemberKey(2), 'session.members');
});

test('connector tab presence controls popover actions and settings segments', () => {
  const { hasConnectorTab, popoverActionIds, settingsSegmentIds } = evaluateBundle().__logic;
  assert.equal(hasConnectorTab([{ options: { id: 'installed' } }]), false);
  assert.equal(hasConnectorTab([{ options: { id: 'connectors' } }]), true);
  assert.deepEqual(popoverActionIds(false), ['global-groups']);
  assert.deepEqual(popoverActionIds(true), ['global-groups', 'connectors']);
  assert.deepEqual(settingsSegmentIds(false), ['groups', 'mcp', 'connectors']);
  assert.deepEqual(settingsSegmentIds(true), ['groups', 'connectors']);
});

test('session popover footer actions expose global management for the hero', () => {
  const { sessionPopoverActions } = evaluateBundle().__logic;
  const events = [];
  const dispatch = globalThis.window.dispatchEvent;
  globalThis.window.dispatchEvent = (event) => { events.push(event); };
  try {
    const labels = { 'menu.globalGroups': 'Global group management', 'menu.connectors': 'Connectors' };
    const t = (key) => labels[key];
    const hero = sessionPopoverActions(t, false);
    assert.deepEqual(hero.map((action) => action.id), ['global-groups']);
    assert.equal(hero[0].label, 'Global group management');

    const trigger = { id: 'hero-trigger' };
    hero[0].onSelect(trigger);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'mcp-skill-manager:open-panel');
    assert.deepEqual(events[0].detail, { tab: 'groups', trigger });

    const header = sessionPopoverActions(t, true);
    assert.deepEqual(header.map((action) => action.id), ['global-groups', 'connectors']);
    assert.equal(header[1].label, 'Connectors');
  } finally {
    globalThis.window.dispatchEvent = dispatch;
  }
});

test('popover footer actions close the popover before opening the manager', () => {
  const { runPopoverAction } = evaluateBundle().__logic;
  const calls = [];
  const trigger = { id: 'hero-trigger' };
  runPopoverAction(
    () => calls.push(['close']),
    (target) => calls.push(['open', target]),
    trigger,
  );
  assert.deepEqual(calls, [['close'], ['open', trigger]]);
});

test('countKey chooses the singular key only for one item', () => {
  const { countKey } = evaluateBundle().__logic;
  assert.equal(countKey('group.member', 'group.members', 1), 'group.member');
  assert.equal(countKey('group.member', 'group.members', 0), 'group.members');
  assert.equal(countKey('mcp.tool', 'mcp.tools', 2), 'mcp.tools');
});

test('groupsDraftDirty detects name, switch, and membership changes', () => {
  const { groupsDraftDirty } = evaluateBundle().__logic;
  const original = [{ id: 'g1', name: 'One', enabled: true, skills: ['a'] }];
  assert.equal(groupsDraftDirty(original, [{ id: 'g1', name: 'One', enabled: true, skills: ['a'] }]), false);
  assert.equal(groupsDraftDirty(original, [{ id: 'g1', name: 'Renamed', enabled: true, skills: ['a'] }]), true);
  assert.equal(groupsDraftDirty(original, [{ id: 'g1', name: 'One', enabled: false, skills: ['a'] }]), true);
  assert.equal(groupsDraftDirty(original, [{ id: 'g1', name: 'One', enabled: true, skills: [] }]), true);
});

test('session selection view switches between follow and override', () => {
  const { sessionSelectionView, sessionOverridePayload } = evaluateBundle().__logic;
  const groups = [{ id: 'a', enabled: true }, { id: 'b', enabled: false }];
  assert.deepEqual(sessionSelectionView(null, groups), { followGlobal: true, selected: ['a'] });
  assert.deepEqual(sessionSelectionView(['b'], groups), { followGlobal: false, selected: ['b'] });
  assert.deepEqual(sessionSelectionView(['b', 'missing'], groups), { followGlobal: false, selected: ['b'] });
  assert.equal(sessionOverridePayload(true, ['a']), null);
  assert.deepEqual(sessionOverridePayload(false, ['a', 'b']), ['a', 'b']);
});

test('pending session selection retries once when a session id appears', () => {
  const {
    clearPendingSelection, stagePendingSelection, pendingSelectionReady, markPendingRetried,
  } = evaluateBundle().__logic;
  let pending = stagePendingSelection(clearPendingSelection(), null, ['a']);
  assert.equal(pendingSelectionReady(pending, undefined), false);
  assert.equal(pendingSelectionReady(pending, 'session-1'), true);
  pending = markPendingRetried(pending);
  assert.equal(pendingSelectionReady(pending, 'session-2'), false, 'the retry is spent');

  let same = stagePendingSelection(clearPendingSelection(), 'session-1', null);
  assert.equal(pendingSelectionReady(same, 'session-1'), false, 'same unavailable session does not loop');
  assert.equal(pendingSelectionReady(same, 'session-2'), true, 'a new session may retry once');
  same = markPendingRetried(same);
  assert.equal(pendingSelectionReady(same, 'session-3'), false);
  assert.equal(pendingSelectionReady(clearPendingSelection(), 'session-3'), false);
});

test('popover focus helpers focus the first control and restore the trigger', () => {
  const { focusFirstInPanel, returnFocusTo } = evaluateBundle().__logic;
  const calls = [];
  const first = { focus: () => calls.push('first') };
  const panel = { querySelector: () => first };
  assert.equal(focusFirstInPanel(panel), true);
  assert.deepEqual(calls, ['first']);
  const emptyPanel = { querySelector: () => null, focus: () => calls.push('panel') };
  assert.equal(focusFirstInPanel(emptyPanel), true);
  assert.deepEqual(calls, ['first', 'panel']);
  const trigger = { focus: () => calls.push('trigger') };
  assert.equal(returnFocusTo(trigger), true);
  assert.deepEqual(calls, ['first', 'panel', 'trigger']);
  assert.equal(returnFocusTo(null), false);
});

test('Escape closes the popover and restores focus through the close callback', () => {
  const { handlePopoverKeydown } = evaluateBundle().__logic;
  const calls = [];
  const escape = { key: 'Escape', preventDefault: () => calls.push('prevent') };
  assert.equal(handlePopoverKeydown(escape, () => calls.push('close')), true);
  assert.deepEqual(calls, ['prevent', 'close']);
  const other = { key: 'Enter', preventDefault: () => calls.push('prevent') };
  assert.equal(handlePopoverKeydown(other, () => calls.push('close')), false);
  assert.deepEqual(calls, ['prevent', 'close']);
});

test('popover layout clamps to an 8px gutter at 320px width', () => {
  const { clampPopoverLayout } = evaluateBundle().__logic;
  const narrow = clampPopoverLayout({
    viewportWidth: 320, viewportHeight: 800, panelHeight: 300,
    triggerLeft: 250, triggerTop: 100, triggerBottom: 128,
  });
  assert.deepEqual(narrow, { left: 8, top: 134, width: 304 });
  const flipped = clampPopoverLayout({
    viewportWidth: 320, viewportHeight: 400, panelHeight: 300,
    triggerLeft: 250, triggerTop: 200, triggerBottom: 228,
  });
  assert.deepEqual(flipped, { left: 8, top: 92, width: 304 });
});

test('focus leaving the dialog and trigger closes the popover', () => {
  const { shouldCloseOnFocusLeave } = evaluateBundle().__logic;
  const inside = { id: 'inside' };
  const trigger = { id: 'trigger' };
  const outside = { id: 'outside' };
  const panel = { contains: (node) => node === inside };
  const triggerNode = { contains: (node) => node === trigger };
  assert.equal(shouldCloseOnFocusLeave(panel, triggerNode, inside), false);
  assert.equal(shouldCloseOnFocusLeave(panel, triggerNode, trigger), false);
  assert.equal(shouldCloseOnFocusLeave(panel, triggerNode, outside), true);
  assert.equal(shouldCloseOnFocusLeave(panel, triggerNode, null), true);
});

test('busy completion restores the last row only when focus left the dialog', () => {
  const { shouldRestoreRowFocus } = evaluateBundle().__logic;
  const active = { id: 'active' };
  const row = { id: 'row', isConnected: true };
  const panel = { contains: (node) => node === active };
  assert.equal(shouldRestoreRowFocus(panel, active, row), false);
  assert.equal(shouldRestoreRowFocus(panel, { id: 'body' }, row), true);
  assert.equal(shouldRestoreRowFocus(panel, { id: 'body' }, { ...row, isConnected: false }), false);
  assert.equal(shouldRestoreRowFocus(null, null, row), false);
});

test('closeThenNavigate closes the settings modal before navigation', () => {
  const { closeThenNavigate } = evaluateBundle().__logic;
  const calls = [];
  closeThenNavigate(() => calls.push('close'), () => calls.push('navigate'));
  assert.deepEqual(calls, ['close', 'navigate']);
  const noClose = [];
  closeThenNavigate(undefined, () => noClose.push('navigate'));
  assert.deepEqual(noClose, ['navigate']);
});

test('filterGroupRows: filters the rail by name, case-insensitively, keeping order', () => {
  const { filterGroupRows } = evaluateBundle().__logic;
  const groups = [
    { id: 'a', name: 'Frontend', enabled: true, skills: [] },
    { id: 'b', name: 'backend', enabled: true, skills: [] },
    { id: 'c', name: 'Data', enabled: true, skills: [] },
  ];
  assert.deepEqual(filterGroupRows(groups, ''), groups);
  assert.deepEqual(filterGroupRows(groups, 'END'), [groups[0], groups[1]]);
  assert.deepEqual(filterGroupRows(groups, 'zzz'), []);
});

test('groupDraftOperations: identical draft yields no operations', () => {
  const { groupDraftOperations } = evaluateBundle().__logic;
  const groups = [
    { id: 'g1', name: 'One', enabled: true, skills: ['alpha'] },
    { id: 'g2', name: 'Two', enabled: false, skills: [] },
  ];
  assert.deepEqual(groupDraftOperations(groups, JSON.parse(JSON.stringify(groups))), {
    deletions: [], creations: [], updates: [],
  });
});

test('groupDraftOperations: reports rename, enable and skill deltas per group', () => {
  const { groupDraftOperations } = evaluateBundle().__logic;
  const original = [
    { id: 'g1', name: 'One', enabled: true, skills: ['alpha', 'beta'] },
    { id: 'g2', name: 'Two', enabled: true, skills: ['gamma'] },
  ];
  const draft = [
    { id: 'g1', name: 'One renamed', enabled: false, skills: ['alpha', 'delta'] },
    { id: 'g2', name: 'Two', enabled: true, skills: ['gamma'] },
  ];
  assert.deepEqual(groupDraftOperations(original, draft), {
    deletions: [],
    creations: [],
    updates: [{ id: 'g1', name: 'One renamed', enabled: false, addSkills: ['delta'], removeSkills: ['beta'] }],
  });
});

test('groupDraftOperations: reports deletions and trimmed creations', () => {
  const { groupDraftOperations } = evaluateBundle().__logic;
  const original = [{ id: 'g1', name: 'One', enabled: true, skills: [] }];
  const draft = [
    { id: 'new:7', name: '  Fresh  ', enabled: false, skills: ['alpha'] },
  ];
  assert.deepEqual(groupDraftOperations(original, draft), {
    deletions: ['g1'],
    creations: [{ name: 'Fresh', enabled: false, skills: ['alpha'] }],
    updates: [],
  });
});

test('connectorsNavigationPlan: openTab, page store, DOM tab, and none', () => {
  const { connectorsNavigationPlan } = evaluateBundle().__logic;
  assert.equal(connectorsNavigationPlan({ hasOpenTab: true, hasOpenList: true, hasPageStore: true, hasTabLabel: true }), 'open-tab');
  assert.equal(connectorsNavigationPlan({ hasOpenTab: false, hasOpenList: true, hasPageStore: true, hasTabLabel: true }), 'page-store');
  assert.equal(connectorsNavigationPlan({ hasOpenTab: false, hasOpenList: true, hasPageStore: false, hasTabLabel: true }), 'dom-tab');
  assert.equal(connectorsNavigationPlan({ hasOpenTab: false, hasOpenList: true, hasPageStore: false, hasTabLabel: false }), 'none');
  assert.equal(connectorsNavigationPlan({ hasOpenTab: false, hasOpenList: false, hasPageStore: true, hasTabLabel: true }), 'none');
  assert.equal(connectorsNavigationPlan(null), 'none');
});

test('openConnectorsTab: prefers a future openTab', () => {
  const { openConnectorsTab } = evaluateBundle().__logic;
  const calls = [];
  const ctx = {
    get: () => ({ openTab: (tab) => calls.push(['openTab', tab]) }),
    slots: { entries: () => [] },
  };
  assert.equal(openConnectorsTab(ctx), true);
  assert.deepEqual(calls, [['openTab', 'connectors']]);
});

test('openConnectorsTab: uses the Plugins page store and self-checks the tab', () => {
  const { openConnectorsTab } = evaluateBundle().__logic;
  const calls = [];
  let tab = 'installed';
  const page = {
    actions: { setTab: (next) => { calls.push(['setTab', next]); tab = next; } },
    getSnapshot: () => ({ tab }),
  };
  const ctx = {
    get: () => ({ openList: () => { calls.push(['openList']); } }),
    slots: { entries: (key) => (key === 'main'
      ? [{ options: { key: 'plugins' }, store: { create: () => page } }]
      : []) },
  };
  assert.equal(openConnectorsTab(ctx), true);
  assert.deepEqual(calls, [['openList'], ['setTab', 'connectors']]);
});

test('openConnectorsTab: reports failure when the page store keeps the installed tab', () => {
  const { openConnectorsTab } = evaluateBundle().__logic;
  const page = { actions: { setTab: () => {} }, getSnapshot: () => ({ tab: 'installed' }) };
  const ctx = {
    get: () => ({ openList: () => {} }),
    slots: { entries: (key) => (key === 'main'
      ? [{ options: { key: 'plugins' }, store: { create: () => page } }]
      : []) },
  };
  assert.equal(openConnectorsTab(ctx), false);
});

test('openConnectorsTab: falls back to clicking the labeled tab', () => {
  const plugin = evaluateBundle();
  const calls = [];
  globalThis.document.querySelectorAll = () => [{ textContent: '连接器', click: () => calls.push('click') }];
  const ctx = {
    get: () => ({ openList: () => calls.push('openList') }),
    slots: { entries: (key) => (key === 'plugins.tab'
      ? [{ options: { id: 'connectors', label: () => '连接器' } }]
      : []) },
  };
  assert.equal(plugin.__logic.openConnectorsTab(ctx), true);
  assert.deepEqual(calls, ['openList', 'click']);
});

test('openConnectorsTab: returns false without plugin navigation', () => {
  const { openConnectorsTab } = evaluateBundle().__logic;
  assert.equal(openConnectorsTab({ get: () => undefined }), false);
  assert.equal(openConnectorsTab(null), false);
});

test('isImportableMcp: only user servers when the official Connectors plugin exists', () => {
  const { isImportableMcp } = evaluateBundle().__logic;
  assert.equal(isImportableMcp({ source: 'user' }, true), true);
  assert.equal(isImportableMcp({ source: 'profile' }, true), false, 'profile servers stay host-managed');
  assert.equal(isImportableMcp({ source: 'user' }, false), false, 'no import without Connectors');
  assert.equal(isImportableMcp({ source: 'user' }, undefined), false, 'no import when presence is unknown');
  assert.equal(isImportableMcp({}, true), false, 'a server without a source is not importable');
  assert.equal(isImportableMcp(undefined, true), false, 'missing server is not importable');
  assert.equal(isImportableMcp(null, true), false, 'null server is not importable');
});
