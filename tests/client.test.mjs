/**
 * Smoke tests for the dsh-mcp-skill-manager client half bundle.
 *
 * The client half is a classic script in the client-modules format
 * (`window.__ModuleLoader__.load({ id, factory })`). These tests evaluate it
 * with stubbed browser globals and a stubbed `react` seed word, then verify:
 *  1. the registration id and the factory's plugin face ({ apply, inject });
 *  2. apply() wires locale dictionaries, the stylesheet, and every slot
 *     registration with the planned ids/orders;
 *  3. the stylesheet effect is fiber-scoped (disposer removes the tag).
 *
 * Run: node --test (auto-discovers tests/*.test.mjs)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

/** Minimal react seed word: components are only defined, never rendered here. */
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
  const styleTags = [];
  const head = {
    appendChild: (tag) => { styleTags.push(tag); },
  };
  const documentStub = {
    head,
    documentElement: { lang: 'en' },
    createElement: (name) => {
      if (name !== 'style') throw new Error(`unexpected createElement(${name})`);
      const tag = { dataset: {}, textContent: '', remove() { const at = styleTags.indexOf(tag); if (at >= 0) styleTags.splice(at, 1); } };
      return tag;
    },
    querySelector: () => null,
  };
  globalThis.window = {
    __ModuleLoader__: { load: (registration) => registrations.push(registration) },
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    innerWidth: 1440,
    innerHeight: 900,
  };
  globalThis.document = documentStub;
  vm.runInThisContext(code, { filename: 'lib/client.js' });
  assert.equal(registrations.length, 1, 'exactly one __ModuleLoader__.load registration');
  const registration = registrations[0];
  const plugin = registration.factory((specifier) => {
    if (specifier === 'react') return reactStub;
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives/client'
      || specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub;
    throw new Error(`unexpected require("${specifier}") — the bundle must only use seed words`);
  });
  return { registration, plugin, styleTags };
}

test('bundle registers under the package id and exports a plugin face', () => {
  const { registration, plugin } = evaluateBundle();
  assert.equal(registration.id, 'dsh-skills-mcp-group-manager');
  assert.equal(typeof plugin.apply, 'function');
  assert.deepEqual(plugin.inject, ['slots', 'locale']);
});

test('apply() wires locale, stylesheet, and all slot registrations', () => {
  const { plugin, styleTags } = evaluateBundle();
  const localeRegs = [];
  const slotInjects = [];
  const slotRegs = [];
  const effects = [];
  const ctx = {
    effect: (callback, label) => {
      const disposer = callback();
      effects.push({ label, disposer });
      return disposer;
    },
    locale: {
      register: (ns, dicts) => {
        localeRegs.push({ ns, dicts });
        return () => {};
      },
      bind: () => (key) => key,
    },
    slots: {
      inject: (key, callback) => { slotInjects.push({ key, callback }); },
      register: (options, component) => { slotRegs.push({ options, component }); return () => {}; },
      entries: () => [],
      subscribe: () => () => {},
    },
    get: () => undefined,
  };
  plugin.apply(ctx);

  // locale dictionaries
  assert.equal(localeRegs.length, 1);
  assert.equal(localeRegs[0].ns, 'mcp-skill-manager');
  assert.equal(typeof localeRegs[0].dicts.zh, 'object');
  assert.equal(typeof localeRegs[0].dicts.en, 'object');
  assert.equal(localeRegs[0].dicts.zh['panel.title'], 'Skills & MCP 管理');
  assert.equal(localeRegs[0].dicts.en['panel.title'], 'Skills & MCP manager');
  assert.equal(localeRegs[0].dicts.zh['header.label'], 'Skills & MCP');
  assert.equal(localeRegs[0].dicts.en['header.label'], 'Skills & MCP');
  assert.equal(localeRegs[0].dicts.zh['hero.groups'], 'Skills');
  assert.equal(localeRegs[0].dicts.en['hero.groups'], 'Skills');
  assert.equal(localeRegs[0].dicts.zh['hero.title'], '会话Skills分组');
  assert.equal(localeRegs[0].dicts.en['hero.title'], 'Session skills groups');
  assert.equal(localeRegs[0].dicts.zh['menu.sessionGroups'], '会话Skills分组');
  assert.equal(localeRegs[0].dicts.en['menu.sessionGroups'], 'Session skills groups');
  assert.equal(localeRegs[0].dicts.en['group.member'], '{count} skill');
  assert.equal(localeRegs[0].dicts.en['mcp.tool'], '{count} tool');
  assert.equal(localeRegs[0].dicts.zh['session.follow'], '跟随全局分组');
  assert.equal(localeRegs[0].dicts.en['session.follow'], 'Follow global groups');
  assert.equal(localeRegs[0].dicts.zh['menu.globalGroups'], '全局分组管理');
  assert.equal(localeRegs[0].dicts.en['menu.globalGroups'], 'Global group management');
  assert.equal(localeRegs[0].dicts.zh['mcp.importConnector'], '导入官方连接器');
  assert.equal(localeRegs[0].dicts.en['mcp.importConnector'], 'Import to Connectors');
  assert.equal(localeRegs[0].dicts.zh['mcp.importConnectorTitle'], '导入到官方连接器配置');
  assert.equal(localeRegs[0].dicts.en['mcp.importConnectorTitle'], 'Import into the official Connectors configuration');
  assert.deepEqual(Object.keys(localeRegs[0].dicts.zh).sort(), Object.keys(localeRegs[0].dicts.en).sort(), 'zh and en dictionaries share the same key set');

  // stylesheet: one style tag, fiber-scoped disposer removes it
  assert.equal(styleTags.length, 1);
  assert.equal(styleTags[0].dataset.plugin, 'dsh-skills-mcp-group-manager');
  assert.equal(styleTags[0].dataset.pluginCss, 'dsh-skills-mcp-group-manager/panel.css');
  assert.ok(styleTags[0].textContent.includes('.msm-dialog'));
  assert.ok(styleTags[0].textContent.includes('.msm-session-dialog'));
  assert.match(styleTags[0].textContent, /\.msm-session-dialog-divider\{[^}]*flex:0 0 100%/, 'footer divider spans the popover');
  assert.ok(styleTags[0].textContent.includes('.msm-settings'));
  assert.ok(styleTags[0].textContent.includes('var(--dsw-alias-'));
  // regression guard: the client must never mutate product layout via
  // `data-phase` selectors or root CSS variables (caused app-wide flicker
  // and broke session transitions in the real GUI)
  assert.ok(!styleTags[0].textContent.includes('data-phase'), 'no data-phase product-layout interference');
  assert.ok(!styleTags[0].textContent.includes('--mcp-skill-manager-panel-shift'), 'no root shift variable');
  const styleEffect = effects.find((effect) => effect.label === 'mcp-skill-manager: styles');
  assert.ok(styleEffect, 'stylesheet effect registered');
  styleEffect.disposer();
  assert.equal(styleTags.length, 0, 'stylesheet disposer removes the tag');

  // slot declarations: management panel, session popover, header button
  assert.deepEqual(slotInjects.map((entry) => entry.key), [
    'shell.overlay',
    'conversation.session.header.actions',
    'conversation.hero.options',
    'settings.section',
    'settings.section.icon',
  ]);
  for (const { callback } of slotInjects) callback();
  assert.equal(slotRegs.length, 5);

  const panel = slotRegs.find((entry) => entry.options.id === 'mcp-skill-manager-panel');
  assert.ok(panel, 'panel registration present');
  assert.equal(panel.options.name, 'shell.overlay');
  assert.equal(panel.options.order, 70);
  assert.equal(panel.options.locale, 'mcp-skill-manager');
  assert.equal(typeof panel.options.label, 'function');
  assert.equal(typeof panel.component, 'function');

  const toggle = slotRegs.find((entry) => entry.options.id === 'mcp-skill-manager-toggle');
  assert.ok(toggle, 'toggle registration present');
  assert.equal(toggle.options.name, 'conversation.session.header.actions');
  assert.equal(toggle.options.order, 10);
  assert.equal(typeof toggle.options.label, 'function');
  assert.equal(typeof toggle.component, 'function');

  const hero = slotRegs.find((entry) => entry.options.id === 'mcp-skill-manager-hero-groups');
  assert.ok(hero, 'new-session Skills entry present');
  assert.equal(hero.options.name, 'conversation.hero.options');
  assert.equal(hero.options.order, 10);
  assert.equal(hero.options.locale, 'mcp-skill-manager');
  assert.equal(typeof hero.options.label, 'function');
  assert.equal(typeof hero.component, 'function');

  const settings = slotRegs.find((entry) => entry.options.id === 'skills-mcp' && entry.options.name === 'settings.section');
  assert.ok(settings, 'settings section registration present');
  assert.equal(settings.options.order, 40);
  assert.equal(settings.options.locale, 'mcp-skill-manager');
  assert.equal(typeof settings.options.label, 'function');
  assert.equal(typeof settings.component, 'function');

  const icon = slotRegs.find((entry) => entry.options.id === 'skills-mcp' && entry.options.name === 'settings.section.icon');
  assert.ok(icon, 'settings section icon registration present');
  assert.equal(typeof icon.component, 'function');

});

test('global manager is the centered dialog host and both session entries use the GearIcon', () => {
  // The shell.overlay entry mounts the dialog host; the docked panel is gone.
  assert.match(code, /}, ManagerDialogHost\)\);/, 'shell.overlay mounts the dialog host');
  assert.ok(!/function ManagerPanel\(/.test(code), 'the docked panel implementation is removed');
  assert.ok(!/window\.localStorage/.test(code), 'the dialog no longer restores an open state');

  assert.match(code, /\.msm-dialog\[role=dialog\]\{[^}]*width:min\(960px,calc\(100vw - 48px\)\)/, 'dialog width token');
  assert.match(code, /\.msm-dialog\[role=dialog\]\{[^}]*height:min\(720px,calc\(100vh - 48px\)\)/, 'dialog height token');
  assert.match(code, /\.msm-dialog\.msm-dialog[^']*|h\(Modal, \{ open, onClose/, 'dialog renders through the primitives Modal');

  const gear = [...code.matchAll(/icon: h\(GearIcon, \{ size: 14 \}\)/g)].length;
  assert.equal(gear, 2, 'header and hero both pass the GearIcon');
  const heroStart = code.indexOf('function HeroSessionGroupsButton');
  const heroEnd = code.indexOf('\n    }\n', heroStart);
  assert.ok(heroStart > 0 && heroEnd > heroStart, 'hero entry found');
  const heroSource = code.slice(heroStart, heroEnd);
  assert.match(heroSource, /icon: h\(GearIcon, \{ size: 14 \}\)/, 'hero entry reuses the GearIcon');
  assert.match(heroSource, /actions: sessionPopoverActions\(t, false\)/, 'hero popover passes only the global management action');
  assert.match(code, /runPopoverAction\(dismiss, action\.onSelect, triggerRef\.current\)/, 'footer actions close the popover before opening the manager');
  assert.match(code, /h\('h2', \{ id: ids\.title, className: 'msm-session-dialog-title' \}, t\('menu\.sessionGroups'\)\)/, 'header and hero popovers share one title key');
  assert.ok(!code.includes('window.confirm'), 'no blocking confirm dialog remains');
});

test('manager dialog offers importing user MCP servers into official Connectors', () => {
  assert.match(code, /rpc\('manager\.mcp\.importToConnector', \{ serverName: server\.serverName \}\)/, 'import RPC call');
  assert.match(code, /isImportableMcp\(server, connectors\)/, 'row visibility uses the importability predicate');
  assert.match(code, /className: 'msm-import-connector'/, 'import button class present');
  assert.match(code, /title: t\('mcp\.importConnectorTitle'\)/, 'import button title key');
  assert.match(code, /h\(McpPane, \{[^}]*\bconnectors\b[^}]*\bonImport: importServer\b/, 'ManagerDialog passes connectors and import handler to McpPane');
  const mcpStart = code.indexOf('function McpPane(');
  const mcpEnd = code.indexOf('\n    }\n', mcpStart);
  assert.ok(mcpStart > 0 && mcpEnd > mcpStart, 'McpPane found');
  const mcpSource = code.slice(mcpStart, mcpEnd);
  assert.match(mcpSource, /function McpPane\(\{[^}]*\bconnectors\b[^}]*\bonImport\b/, 'McpPane accepts connectors and onImport props');
  assert.match(mcpSource, /onClick: \(\) => onImport\(server\)/, 'import button calls onImport with the server');
  const confirmIndex = mcpSource.indexOf('msm-inline-confirm');
  const importIndex = mcpSource.indexOf('msm-import-connector');
  assert.ok(confirmIndex > 0 && importIndex > confirmIndex, 'import button lives in the non-confirming row branch');
});
