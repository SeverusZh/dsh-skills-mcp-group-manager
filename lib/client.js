/**
 * dsh-mcp-skill-manager — client half (browser).
 *
 * A bundle-plugin client half: a classic script in the client-modules format
 * (`window.__ModuleLoader__.load({ id, factory })`). The factory is CJS-style
 * and may require only platform seed words (`react`, `react/jsx-runtime`,
 * `@deepseek-ai/dsh-client-ui-primitives/client`); everything else is self-contained.
 * The exports are the Cordis plugin face: `{ apply, inject }`.
 *
 * UI: a left-docked management panel registered in the additive `shell.overlay`
 * slot (root scope), a per-session group popover in the same overlay layer, and
 * a button in `conversation.session.header.actions` (session scope) that opens
 * the popover for its own session id. The panel manages skill groups
 * (create/rename/delete/enable, add/remove member skills) and MCP servers
 * (toggle/add/remove); the popover selects which groups a single session
 * injects. Both call the host RPC route `POST /plugins/dsh-mcp-skill-manager/rpc`
 * (bundle plugins have
 * no `harness.handle`/`host.call`; the host serves the same business logic over
 * one JSON POST route with body { method, args } → { ok, value } | { ok: false,
 * error }).
 *
 * Interaction model: loading / empty / error states; optimistic local updates
 * with rollback on RPC failure; busy gating; localStorage remembers the open
 * state; the header button and the panel sync through a window event.
 *
 * Lifecycle: every side effect is fiber-scoped — locale dictionaries and the
 * stylesheet are installed through ctx.effect (disposed on unload), slot
 * registrations go through ctx.slots.inject/register (fiber-owned), and all
 * component effects (measurement, yield, storage, event listeners) return
 * cleanups. No live data is serialized: only plain JSON from the RPC route.
 */
window.__ModuleLoader__.load({
  id: 'dsh-skills-mcp-group-manager',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    let react = require('react');
    const h = react.createElement;
    let primitives;
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives/client');
    } catch {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives');
    }
    const {
      Button,
      Menu,
      SegmentedControl,
      Switch,
      Checkbox,
      IconSettingsOutlineRegular,
      IconChevronDownOutlineRegular,
    } = primitives;

    // ── constants ──────────────────────────────────────────────────────────
    const PANEL_WIDTH = 320;
    const PANEL_DOCK_TOP = 64;
    const PANEL_DOCK_LEFT = 18;
    const PANEL_DOCK_BOTTOM = 48;
    const PANEL_GAP = 14;
    const PANEL_COMPACT_BREAKPOINT = 960;
    const STORAGE_KEY = 'dsh-mcp-skill-manager:panel:v1';
    const OPEN_PANEL_EVENT = 'mcp-skill-manager:open-panel';
    const SESSION_EVENT = 'mcp-skill-manager:session-popover';
    const SESSION_POPOVER_WIDTH = 312;
    const SETTINGS_SECTION_ID = 'skills-mcp';
    const CONNECTORS_TAB_ID = 'connectors';
    const CONNECTORS_PACKAGE = '@deepseek-ai/dsh-client-ui-connectors';
    const RPC_PATH = '/plugins/dsh-skills-mcp-group-manager/rpc';
    const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

    // ── dictionaries ────────────────────────────────────────────────────────
    const zh = {
      'panel.title': 'Skills & MCP 管理',
      'panel.aria': 'Skills & MCP 管理面板',
      'panel.collapse': '收起面板',
      'badge.aria': '打开 MCP 与 Skills 管理面板',
      'badge.title': 'MCP 与 Skills 管理',
      'badge.label': '管理',
      'toggle.aria': '打开当前会话的分组选择',
      'toggle.title': '当前会话的技能分组',
      'toggle.label': '会话分组',
      'header.label': 'Skills & MCP',
      'header.title': 'Skills & MCP',
      'menu.sessionGroups': '会话分组',
      'menu.globalGroups': '全局分组管理',
      'menu.connectors': '连接器',
      'tab.groups': '分组',
      'tab.mcp': 'MCP',
      'state.loading': '加载中…',
      'state.retry': '重试',
      'group.create': '新建',
      'group.createPlaceholder': '新分组名称',
      'group.empty': '还没有分组。创建一个分组并加入技能，即可控制注入到会话的技能目录。',
      'group.member': '{count} 个技能',
      'group.members': '{count} 个技能',
      'group.rename': '重命名',
      'group.delete': '删除分组',
      'group.expand': '展开分组',
      'group.collapse': '收起分组',
      'group.selectAll': '全选',
      'group.deselectAll': '全不选',
      'group.removeSelected': '移除选中({count})',
      'group.selectAllFiltered': '全选',
      'group.deselectAllFiltered': '全不选',
      'group.addSelected': '添加选中({count})',
      'group.deleteConfirm': '确定删除该分组?其成员技能不会从其他分组移除。',
      'group.detailTitle': '分组:{name}',
      'group.membersLabel': '成员技能',
      'group.memberSearchPlaceholder': '搜索成员…',
      'group.noMembers': '该分组还没有成员技能。',
      'group.pickerLabel': '添加技能',
      'group.searchPlaceholder': '搜索技能…',
      'group.noMatch': '没有匹配的技能。',
      'group.allAdded': '全部技能已加入该分组。',
      'group.addSkill': '将 {skill} 加入分组',
      'group.removeSkill': '从分组移除 {skill}',
      'mcp.empty': '没有 MCP 服务器。',
      'mcp.sourceUser': '用户',
      'mcp.sourceProfile': '配置',
      'mcp.tools': '{count} 个工具',
      'mcp.enable': '启用 {name}',
      'mcp.disable': '停用 {name}',
      'mcp.remove': '删除 {name}',
      'mcp.removeConfirm': '确定删除 MCP 服务器 {name}?',
      'mcp.addTitle': '新增 MCP 服务器',
      'mcp.formName': 'serverName(字母/数字/_/-)',
      'mcp.formCommand': '命令(如 npx)',
      'mcp.formArgs': '参数(空格分隔,可选)',
      'mcp.formUrl': 'URL(streamable-http)',
      'mcp.add': '新增',
      'mcp.formErrorName': 'serverName 需匹配 ^[A-Za-z0-9_-]{1,32}$',
      'mcp.formErrorCommand': 'stdio 传输需要非空命令',
      'mcp.formErrorUrl': 'streamable-http 传输需要非空 URL',
      'mcp.tool': '{count} 个工具',
      'session.title': '会话技能分组',
      'session.aria': '当前会话的技能分组选择',
      'session.follow': '跟随全局分组',
      'session.followHint': '本会话沿用全局分组启用状态。',
      'session.overrideHint': '本会话使用自己的分组选择。',
      'session.save': '保存',
      'session.saving': '保存中…',
      'session.close': '关闭会话分组',
      'session.openPanel': '全局管理',
      'session.loading': '加载会话分组…',
      'session.retry': '重试',
      'session.unavailable': '该会话已归档或不可用，无法修改会话分组。',
      'session.empty': '还没有分组，可在全局管理中创建。',
      'session.member': '{count} 个技能',
      'session.members': '{count} 个技能',
      'session.discardConfirm': '有未保存的会话分组改动，确定关闭？',
      'settings.nav': 'Skills & MCP',
      'settings.groups': '分组',
      'settings.mcp': 'MCP',
      'settings.connectors': '连接器',
      'settings.newGroup': '新建分组',
      'settings.groupName': '分组名称',
      'settings.enabled': '启用',
      'settings.members': '成员技能',
      'settings.save': '保存',
      'settings.discard': '丢弃',
      'settings.noGroups': '还没有分组。',
      'settings.noSkills': '还没有可用的技能。',
      'settings.nameRequired': '分组名称不能为空。',
      'settings.transport': '传输',
      'settings.connectorsPresent': 'MCP 服务器由官方连接器管理。',
      'settings.connectorsAbsent': '未检测到官方连接器插件，MCP 仍由本插件管理。',
      'settings.openConnectors': '打开连接器',
      'settings.openPlugins': '打开插件页',
    };
    const en = {
      'panel.title': 'Skills & MCP manager',
      'panel.aria': 'Skills & MCP manager panel',
      'panel.collapse': 'Collapse panel',
      'badge.aria': 'Open the MCP & Skills manager panel',
      'badge.title': 'MCP & Skills manager',
      'badge.label': 'Manage',
      'toggle.aria': 'Open the skill-group selection for this session',
      'toggle.title': 'Skill groups for this session',
      'toggle.label': 'Session groups',
      'header.label': 'Skills & MCP',
      'header.title': 'Skills & MCP',
      'menu.sessionGroups': 'Session groups',
      'menu.globalGroups': 'Global group management',
      'menu.connectors': 'Connectors',
      'tab.groups': 'Groups',
      'tab.mcp': 'MCP',
      'state.loading': 'Loading…',
      'state.retry': 'Retry',
      'group.create': 'Create',
      'group.createPlaceholder': 'New group name',
      'group.empty': 'No groups yet. Create a group and add skills to control which skills are injected into sessions.',
      'group.member': '{count} skill',
      'group.members': '{count} skills',
      'group.rename': 'Rename',
      'group.delete': 'Delete group',
      'group.expand': 'Expand group',
      'group.collapse': 'Collapse group',
      'group.selectAll': 'Select all',
      'group.deselectAll': 'Deselect all',
      'group.removeSelected': 'Remove selected ({count})',
      'group.selectAllFiltered': 'Select all',
      'group.deselectAllFiltered': 'Deselect all',
      'group.addSelected': 'Add selected ({count})',
      'group.deleteConfirm': 'Delete this group? Its member skills are not removed from other groups.',
      'group.detailTitle': 'Group: {name}',
      'group.membersLabel': 'Member skills',
      'group.memberSearchPlaceholder': 'Search members…',
      'group.noMembers': 'This group has no member skills yet.',
      'group.pickerLabel': 'Add skills',
      'group.searchPlaceholder': 'Search skills…',
      'group.noMatch': 'No matching skills.',
      'group.allAdded': 'All skills are already in this group.',
      'group.addSkill': 'Add {skill} to the group',
      'group.removeSkill': 'Remove {skill} from the group',
      'mcp.empty': 'No MCP servers.',
      'mcp.sourceUser': 'user',
      'mcp.sourceProfile': 'profile',
      'mcp.tools': '{count} tools',
      'mcp.enable': 'Enable {name}',
      'mcp.disable': 'Disable {name}',
      'mcp.remove': 'Remove {name}',
      'mcp.removeConfirm': 'Remove MCP server {name}?',
      'mcp.addTitle': 'Add MCP server',
      'mcp.formName': 'serverName (letters/digits/_/-)',
      'mcp.formCommand': 'Command (e.g. npx)',
      'mcp.formArgs': 'Args (space-separated, optional)',
      'mcp.formUrl': 'URL (streamable-http)',
      'mcp.add': 'Add',
      'mcp.formErrorName': 'serverName must match ^[A-Za-z0-9_-]{1,32}$',
      'mcp.formErrorCommand': 'stdio transport requires a non-empty command',
      'mcp.formErrorUrl': 'streamable-http transport requires a non-empty URL',
      'mcp.tool': '{count} tool',
      'session.title': 'Session skill groups',
      'session.aria': 'Skill-group selection for this session',
      'session.follow': 'Follow global groups',
      'session.followHint': 'This session follows the global group toggles.',
      'session.overrideHint': 'This session uses its own group selection.',
      'session.save': 'Save',
      'session.saving': 'Saving…',
      'session.close': 'Close session groups',
      'session.openPanel': 'Global manager',
      'session.loading': 'Loading session groups…',
      'session.retry': 'Retry',
      'session.unavailable': 'This session is archived or unavailable; its groups cannot be changed.',
      'session.empty': 'No groups yet. Create one in the global manager.',
      'session.member': '{count} skill',
      'session.members': '{count} skills',
      'session.discardConfirm': 'Discard unsaved session-group changes?',
      'settings.nav': 'Skills & MCP',
      'settings.groups': 'Groups',
      'settings.mcp': 'MCP',
      'settings.connectors': 'Connectors',
      'settings.newGroup': 'New group',
      'settings.groupName': 'Group name',
      'settings.enabled': 'Enabled',
      'settings.members': 'Member skills',
      'settings.save': 'Save',
      'settings.discard': 'Discard',
      'settings.noGroups': 'No groups yet.',
      'settings.noSkills': 'No skills available.',
      'settings.nameRequired': 'Group names cannot be empty.',
      'settings.transport': 'Transport',
      'settings.connectorsPresent': 'MCP servers are managed by the official Connectors plugin.',
      'settings.connectorsAbsent': 'The official Connectors plugin is not enabled; this plugin still manages MCP.',
      'settings.openConnectors': 'Open Connectors',
      'settings.openPlugins': 'Open Plugins',
    };

    /** Fallback translator when the framework `t` prop is unavailable. */
    function dictFor() {
      const lang = (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) || 'en';
      return lang.toLowerCase().startsWith('zh') ? zh : en;
    }
    function makeT(t) {
      if (typeof t === 'function') return t;
      const dict = dictFor();
      return (key, params) => {
        let text = dict[key] ?? key;
        if (params !== undefined) {
          for (const [name, value] of Object.entries(params)) {
            text = text.split(`{${name}}`).join(String(value));
          }
        }
        return text;
      };
    }

    // ── native navigation and connector presence ───────────────────────────
    /** Optional client context, used by slot components for optional services. */
    let clientCtx = null;
    /** Connector-tab presence store; replaced by apply() once the slots service exists. */
    let connectorPresence = { get: () => false, subscribe: () => () => {} };

    /** Whether a plugins.tab ledger contains the official Connectors tab. */
    function hasConnectorTab(entries) {
      return Array.isArray(entries) && entries.some((entry) => entry?.options?.id === CONNECTORS_TAB_ID);
    }
    /** Header menu action ids for the current connector availability. */
    function headerMenuActions(hasConnectors) {
      const actions = ['session-groups', 'global-groups'];
      if (hasConnectors) actions.push('connectors');
      return actions;
    }
    /** Visible settings segments: MCP yields to the official Connectors tab when present. */
    function settingsSegmentIds(hasConnectors) {
      return hasConnectors ? ['groups', 'connectors'] : ['groups', 'mcp', 'connectors'];
    }
    /** Pick the singular or plural translation key for one count. */
    function countKey(singular, plural, count) {
      return count === 1 ? singular : plural;
    }
    /** Copy groups so a settings draft never mutates the host snapshot. */
    function cloneGroups(groups) {
      return groups.map((group) => ({
        id: group.id,
        name: group.name,
        enabled: group.enabled,
        skills: [...group.skills],
      }));
    }
    /** Whether the group draft still differs from the loaded snapshot. */
    function groupsDraftDirty(original, draft) {
      return JSON.stringify(original) !== JSON.stringify(draft);
    }
    /** A connector-presence store backed by slots.entries('plugins.tab'). */
    function createConnectorPresence(ctx) {
      const listeners = new Set();
      let present = false;
      const read = () => {
        try {
          return hasConnectorTab(ctx.slots.entries?.('plugins.tab') ?? []);
        } catch {
          return false;
        }
      };
      const update = () => {
        const next = read();
        if (next === present) return;
        present = next;
        for (const listener of listeners) listener(next);
      };
      update();
      return {
        get: () => present,
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        update,
      };
    }
    /** Subscribe a component to the connector tab ledger. */
    function useConnectorPresence() {
      const [present, setPresent] = react.useState(() => connectorPresence.get());
      react.useEffect(() => {
        setPresent(connectorPresence.get());
        return connectorPresence.subscribe(setPresent);
      }, []);
      return present;
    }

    // ── RPC client ─────────────────────────────────────────────────────────
    /** Build the thrown error for a failed RPC envelope, keeping code/fields. */
    function rpcFailure(data, method) {
      const error = new Error(typeof data.error === 'string' ? data.error : `RPC ${method} failed`);
      if (typeof data.code === 'string') error.code = data.code;
      if (data.fields !== undefined) error.fields = data.fields;
      return error;
    }
    async function rpc(method, args) {
      const res = await fetch(RPC_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, args: args ?? {} }),
      });
      const data = await res.json();
      if (!data.ok) throw rpcFailure(data, method);
      return data.value;
    }
    function errorMessage(error) {
      return error instanceof Error ? error.message : String(error);
    }

    // ── icons (inline SVG, currentColor) ───────────────────────────────────
    function GearIcon({ size }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: '1.3', strokeLinecap: 'round', 'aria-hidden': true },
        h('circle', { cx: '8', cy: '8', r: '2.4' }),
        h('path', { d: 'M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M12.4 3.6L11 5M5 11l-1.4 1.4' }),
      );
    }
    function ChevronIcon({ size, direction }) {
      const paths = {
        left: 'M10 3L7 6l3 3',
        right: 'M6 3l3 3-3 3',
        down: 'M3 6l3 3 3-3',
        up: 'M3 9l3-3 3 3',
      };
      const d = paths[direction] ?? paths.down;
      return h('svg', { width: size, height: size, viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor', strokeWidth: '1.5', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d }),
      );
    }
    function PlusIcon({ size }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor', strokeWidth: '1.5', strokeLinecap: 'round', 'aria-hidden': true },
        h('path', { d: 'M6 2.5v7M2.5 6h7' }),
      );
    }
    function XIcon({ size }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor', strokeWidth: '1.5', strokeLinecap: 'round', 'aria-hidden': true },
        h('path', { d: 'M3 3l6 6M9 3l-6 6' }),
      );
    }
    function PencilIcon({ size }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor', strokeWidth: '1.3', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M8.6 1.9l1.5 1.5L3.4 10H2V8.6L8.6 1.9Z' }),
        h('path', { d: 'M7.4 3.1l1.5 1.5' }),
      );
    }

    // ── geometry ───────────────────────────────────────────────────────────
    function initialBounds() {
      if (typeof window === 'undefined') return { width: 1440, height: 900, anchorLeft: 0 };
      return { width: window.innerWidth, height: window.innerHeight, anchorLeft: 0 };
    }
    function readStoredOpen() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (raw === null) return false;
        const parsed = JSON.parse(raw);
        return parsed.open === true;
      } catch {
        return false;
      }
    }
    function resolveGeometry(bounds) {
      const compact = bounds.width <= PANEL_COMPACT_BREAKPOINT;
      if (compact) {
        return {
          x: 12,
          y: 12,
          width: Math.max(160, Math.min(PANEL_WIDTH, bounds.width - 24)),
          height: Math.max(120, bounds.height - 24),
          compact: true,
        };
      }
      const maxX = Math.max(12, bounds.width - PANEL_WIDTH - 12);
      const x = Math.min(Math.max(bounds.anchorLeft + PANEL_DOCK_LEFT, 12), maxX);
      return {
        x,
        y: PANEL_DOCK_TOP,
        width: PANEL_WIDTH,
        height: Math.max(120, bounds.height - PANEL_DOCK_TOP - PANEL_DOCK_BOTTOM),
        compact: false,
      };
    }

    // ── selection logic (pure; exported as __logic for unit tests) ─────────
    /** Candidates for the picker: not already members, matching the query. */
    function filterCandidates(skills, members, query) {
      const q = query.trim().toLowerCase();
      return skills.filter((skill) =>
        !members.includes(skill.name)
        && (q.length === 0
          || skill.name.toLowerCase().includes(q)
          || (skill.description ?? '').toLowerCase().includes(q)));
    }
    /** Filter a member name list by the query (name match only). */
    function filterMembers(members, query) {
      const q = query.trim().toLowerCase();
      if (q.length === 0) return members;
      return members.filter((name) => name.toLowerCase().includes(q));
    }
    /** Toggle one name in a Set (immutable). */
    function toggleInSet(set, name) {
      const next = new Set(set);
      if (next.has(name)) next.delete(name); else next.add(name);
      return next;
    }
    /** Select every filtered candidate (union with the current selection). */
    function selectAllFiltered(filtered, selected) {
      const next = new Set(selected);
      for (const skill of filtered) next.add(skill.name);
      return next;
    }
    /** Deselect every filtered candidate (keeps non-filtered selections). */
    function clearAllFiltered(filtered, selected) {
      const next = new Set(selected);
      for (const skill of filtered) next.delete(skill.name);
      return next;
    }
    /** Select all members when not all are selected; clear them when all are. */
    function toggleAllMembers(members, selected) {
      const allSelected = members.length > 0 && members.every((name) => selected.has(name));
      const next = new Set(selected);
      if (allSelected) {
        for (const name of members) next.delete(name);
      } else {
        for (const name of members) next.add(name);
      }
      return next;
    }
    /** Append the selected names to the member list, deduped. */
    function addSelectedToGroup(members, selected) {
      const next = [...members];
      for (const name of selected) if (!next.includes(name)) next.push(name);
      return next;
    }
    /** Remove exactly the selected names from the member list. */
    function removeSelectedFromGroup(members, selected) {
      return members.filter((name) => !selected.has(name));
    }

    // ── session selection logic (pure; exported as __logic for unit tests) ──
    /** Ids enabled globally, in group order. */
    function globallyEnabledGroupIds(groups) {
      return groups.filter((group) => group.enabled).map((group) => group.id);
    }
    /**
     * Normalize a host override: null inherits, arrays keep known group ids in
     * order without duplicates, and deleted ids never survive.
     */
    function normalizeOverride(enabledGroupIds, groups) {
      if (enabledGroupIds === null || enabledGroupIds === undefined) return null;
      if (!Array.isArray(enabledGroupIds)) return null;
      const known = new Set(groups.map((group) => group.id));
      const out = [];
      for (const id of enabledGroupIds) {
        if (typeof id === 'string' && known.has(id) && !out.includes(id)) out.push(id);
      }
      return out;
    }
    /** Initial draft for a session: the override, or the global set when inheriting. */
    function sessionOverrideDraft(override, groups) {
      return override === null ? globallyEnabledGroupIds(groups) : [...override];
    }
    /**
     * Whether a rejection means THIS session cannot be edited. A missing group
     * is also a not-found, so the field map must name the session.
     */
    function isSessionUnavailable(error, sessionId) {
      if (error === null || typeof error !== 'object' || error.code !== 'not-found') return false;
      const fields = error.fields;
      if (fields === null || typeof fields !== 'object' || typeof fields.sessionId !== 'string') return false;
      return sessionId === undefined || fields.sessionId === sessionId;
    }
    /** Toggle one group id in an id list (immutable). */
    function toggleGroupId(ids, id) {
      return ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id];
    }
    /** Translation key for one group's member count (English plural). */
    function sessionMemberKey(count) {
      return count === 1 ? 'session.member' : 'session.members';
    }
    /** Whether the local draft differs from the loaded session selection. */
    function sessionSelectionDirty(initialFollow, initialIds, followGlobal, draft) {
      if (initialFollow !== followGlobal) return true;
      if (followGlobal) return false;
      if (initialIds.length !== draft.length) return true;
      const initial = new Set(initialIds);
      return draft.some((id) => !initial.has(id));
    }

    // ── group card ─────────────────────────────────────────────────────────
    function GroupCard({ t, group, skills, busy, onDelete, onRename, onSetEnabled, onAddSkills, onRemoveSkills }) {
      const [editing, setEditing] = react.useState(false);
      const [draft, setDraft] = react.useState(group.name);
      const [expanded, setExpanded] = react.useState(false);
      const commit = () => {
        const name = draft.trim();
        if (name.length > 0 && name !== group.name) onRename(name);
        setEditing(false);
      };
      return h('div', { className: 'msm-group', 'data-expanded': expanded || undefined },
        h('div', { className: 'msm-group-row' },
          h('button', {
            type: 'button',
            className: 'msm-group-caret',
            onClick: () => setExpanded((current) => !current),
            'aria-label': expanded ? t('group.collapse') : t('group.expand'),
            title: expanded ? t('group.collapse') : t('group.expand'),
          }, h(ChevronIcon, { size: 12, direction: expanded ? 'down' : 'right' })),
          h('input', {
            type: 'checkbox',
            className: 'msm-group-check',
            checked: group.enabled,
            disabled: busy,
            onChange: (event) => onSetEnabled(event.target.checked),
            'aria-label': t(countKey('group.member', 'group.members', group.skills.length), { count: group.skills.length }),
          }),
          h('div', { className: 'msm-group-main' },
            editing
              ? h('input', {
                  className: 'msm-input msm-group-edit',
                  value: draft,
                  autoFocus: true,
                  onChange: (event) => setDraft(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') commit();
                    if (event.key === 'Escape') setEditing(false);
                  },
                  onBlur: commit,
                })
              : h('span', {
                  className: 'msm-group-name',
                  onClick: () => setExpanded((current) => !current),
                  onDoubleClick: () => { setDraft(group.name); setEditing(true); },
                  title: group.name,
                }, group.name),
            h('span', { className: 'msm-group-count' }, t(countKey('group.member', 'group.members', group.skills.length), { count: group.skills.length })),
          ),
          h('div', { className: 'msm-group-actions' },
            h('button', {
              type: 'button',
              className: 'msm-icon-button',
              onClick: () => { setDraft(group.name); setEditing(true); },
              'aria-label': t('group.rename'),
              title: t('group.rename'),
              disabled: busy,
            }, h(PencilIcon, { size: 12 })),
            h('button', {
              type: 'button',
              className: 'msm-icon-button msm-danger',
              onClick: onDelete,
              'aria-label': t('group.delete'),
              title: t('group.delete'),
              disabled: busy,
            }, h(XIcon, { size: 12 })),
          ),
        ),
        expanded && h(GroupDetail, {
          t,
          group,
          skills,
          busy,
          onAddSkills: (names) => onAddSkills(group.id, names),
          onRemoveSkills: (names) => onRemoveSkills(group.id, names),
        }),
      );
    }

    // ── group detail (members list + picker, both multi-select) ────────────
    function GroupDetail({ t, group, skills, busy, onAddSkills, onRemoveSkills }) {
      const [query, setQuery] = react.useState('');
      const [memberQuery, setMemberQuery] = react.useState('');
      const [picked, setPicked] = react.useState(() => new Set());
      const [removing, setRemoving] = react.useState(() => new Set());
      const members = group.skills;
      const visibleMembers = filterMembers(members, memberQuery);
      const candidates = filterCandidates(skills, members, query);
      const visibleCandidates = candidates.slice(0, 50);
      return h('div', { className: 'msm-detail' },
        // ── selected members: searchable list with multi-select ────────────
        h('div', { className: 'msm-detail-head' },
          h('span', { className: 'msm-detail-label' }, t('group.membersLabel')),
          h('div', { className: 'msm-bulk-actions' },
            h('button', {
              type: 'button',
              className: 'msm-button msm-button-mini',
              disabled: busy || visibleMembers.length === 0,
              onClick: () => setRemoving((current) => selectAllFiltered(visibleMembers.map((name) => ({ name })), current)),
            }, t('group.selectAll')),
            h('button', {
              type: 'button',
              className: 'msm-button msm-button-mini',
              disabled: busy || visibleMembers.length === 0,
              onClick: () => setRemoving((current) => clearAllFiltered(visibleMembers.map((name) => ({ name })), current)),
            }, t('group.deselectAll')),
            h('button', {
              type: 'button',
              className: 'msm-button msm-button-mini msm-button-danger',
              disabled: busy || removing.size === 0,
              onClick: () => { onRemoveSkills([...removing]); setRemoving(new Set()); },
            }, t('group.removeSelected', { count: removing.size })),
          ),
        ),
        h('input', {
          className: 'msm-input',
          value: memberQuery,
          placeholder: t('group.memberSearchPlaceholder'),
          onChange: (event) => setMemberQuery(event.target.value),
        }),
        members.length === 0
          ? h('div', { className: 'msm-empty' }, t('group.noMembers'))
          : visibleMembers.length === 0
            ? h('div', { className: 'msm-empty' }, t('group.noMatch'))
            : h('div', { className: 'msm-list' },
                visibleMembers.map((name) => h('label', { key: name, className: 'msm-list-row' },
                  h('input', {
                    type: 'checkbox',
                    className: 'msm-row-check',
                    checked: removing.has(name),
                    disabled: busy,
                    onChange: () => setRemoving((current) => toggleInSet(current, name)),
                  }),
                  h('span', { className: 'msm-list-name', title: name }, name),
                )),
              ),
        // ── picker: search + filtered multi-select ─────────────────────────
        h('div', { className: 'msm-detail-head' },
          h('span', { className: 'msm-detail-label' }, t('group.pickerLabel')),
          h('div', { className: 'msm-bulk-actions' },
            h('button', {
              type: 'button',
              className: 'msm-button msm-button-mini',
              disabled: busy || visibleCandidates.length === 0,
              onClick: () => setPicked((current) => selectAllFiltered(visibleCandidates, current)),
            }, t('group.selectAllFiltered')),
            h('button', {
              type: 'button',
              className: 'msm-button msm-button-mini',
              disabled: busy || visibleCandidates.length === 0,
              onClick: () => setPicked((current) => clearAllFiltered(visibleCandidates, current)),
            }, t('group.deselectAllFiltered')),
            h('button', {
              type: 'button',
              className: 'msm-button msm-button-mini msm-button-primary',
              disabled: busy || picked.size === 0,
              onClick: () => { onAddSkills([...picked]); setPicked(new Set()); },
            }, t('group.addSelected', { count: picked.size })),
          ),
        ),
        h('input', {
          className: 'msm-input',
          value: query,
          placeholder: t('group.searchPlaceholder'),
          onChange: (event) => setQuery(event.target.value),
        }),
        visibleCandidates.length === 0
          ? h('div', { className: 'msm-empty' }, query.trim().length > 0 ? t('group.noMatch') : t('group.allAdded'))
          : h('div', { className: 'msm-list msm-picker-list' },
              visibleCandidates.map((skill) => h('label', { key: skill.name, className: 'msm-list-row' },
                h('input', {
                  type: 'checkbox',
                  className: 'msm-row-check',
                  checked: picked.has(skill.name),
                  disabled: busy,
                  onChange: () => setPicked((current) => toggleInSet(current, skill.name)),
                }),
                h('span', { className: 'msm-list-name', title: skill.description ?? '' }, skill.name),
              )),
            ),
      );
    }

    // ── groups tab ──────────────────────────────────────────────────────────
    function GroupSection({ t, state, skills, busy, onCreate, onDelete, onRename, onSetEnabled, onAddSkills, onRemoveSkills }) {
      const [newName, setNewName] = react.useState('');
      const submitCreate = () => {
        const name = newName.trim();
        if (name.length === 0) return;
        setNewName('');
        onCreate(name);
      };
      return h('div', { className: 'msm-section' },
        h('div', { className: 'msm-create-row' },
          h('input', {
            className: 'msm-input',
            value: newName,
            placeholder: t('group.createPlaceholder'),
            disabled: busy,
            onChange: (event) => setNewName(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') submitCreate(); },
          }),
          h('button', {
            type: 'button',
            className: 'msm-button msm-button-primary',
            disabled: busy || newName.trim().length === 0,
            onClick: submitCreate,
          }, t('group.create')),
        ),
        state.groups.length === 0
          ? h('div', { className: 'msm-empty' }, t('group.empty'))
          : h('div', { className: 'msm-group-list' },
              state.groups.map((group) => h(GroupCard, {
                key: group.id,
                t,
                group,
                skills,
                busy,
                onDelete: () => onDelete(group.id),
                onRename: (name) => onRename(group.id, name),
                onSetEnabled: (enabled) => onSetEnabled(group.id, enabled),
                // Two-arg wrapper: GroupCard calls onAddSkills(group.id, names);
                // a one-arg wrapper here would bind `names` to the group id and
                // `for (const name of names)` would iterate the id's characters.
                onAddSkills: (id, names) => onAddSkills(id, names),
                onRemoveSkills: (id, names) => onRemoveSkills(id, names),
              })),
            ),
      );
    }

    // ── MCP add form ─────────────────────────────────────────────────────────
    function McpAddForm({ t, busy, onAdd }) {
      const [serverName, setServerName] = react.useState('');
      const [transport, setTransport] = react.useState('stdio');
      const [command, setCommand] = react.useState('');
      const [args, setArgs] = react.useState('');
      const [url, setUrl] = react.useState('');
      const [formError, setFormError] = react.useState(null);
      const submit = () => {
        const name = serverName.trim();
        if (!SERVER_NAME_PATTERN.test(name)) { setFormError(t('mcp.formErrorName')); return; }
        if (transport === 'stdio') {
          if (command.trim().length === 0) { setFormError(t('mcp.formErrorCommand')); return; }
          const argsList = args.split(/\s+/).filter((part) => part.length > 0);
          onAdd({ serverName: name, transport, command: command.trim(), args: argsList });
        } else {
          if (url.trim().length === 0) { setFormError(t('mcp.formErrorUrl')); return; }
          onAdd({ serverName: name, transport, url: url.trim() });
        }
        setFormError(null);
        setServerName('');
        setCommand('');
        setArgs('');
        setUrl('');
      };
      return h('div', { className: 'msm-form' },
        h('div', { className: 'msm-detail-label' }, t('mcp.addTitle')),
        h('input', {
          className: 'msm-input',
          value: serverName,
          placeholder: t('mcp.formName'),
          disabled: busy,
          onChange: (event) => setServerName(event.target.value),
        }),
        h('div', { className: 'msm-form-row' },
          h('label', { className: 'msm-radio' },
            h('input', { type: 'radio', name: 'msm-transport', checked: transport === 'stdio', onChange: () => setTransport('stdio') }),
            'stdio'),
          h('label', { className: 'msm-radio' },
            h('input', { type: 'radio', name: 'msm-transport', checked: transport === 'streamable-http', onChange: () => setTransport('streamable-http') }),
            'streamable-http'),
        ),
        transport === 'stdio'
          ? h(react.Fragment, null,
              h('input', {
                className: 'msm-input',
                value: command,
                placeholder: t('mcp.formCommand'),
                disabled: busy,
                onChange: (event) => setCommand(event.target.value),
              }),
              h('input', {
                className: 'msm-input',
                value: args,
                placeholder: t('mcp.formArgs'),
                disabled: busy,
                onChange: (event) => setArgs(event.target.value),
              }),
            )
          : h('input', {
              className: 'msm-input',
              value: url,
              placeholder: t('mcp.formUrl'),
              disabled: busy,
              onChange: (event) => setUrl(event.target.value),
            }),
        formError !== null && h('div', { className: 'msm-op-error', role: 'alert' }, formError),
        h('button', {
          type: 'button',
          className: 'msm-button msm-button-primary',
          disabled: busy,
          onClick: submit,
        }, t('mcp.add')),
      );
    }

    // ── MCP tab ─────────────────────────────────────────────────────────────
    function McpSection({ t, servers, busy, onToggle, onRemove, onAdd }) {
      return h('div', { className: 'msm-section' },
        servers.length === 0
          ? h('div', { className: 'msm-empty' }, t('mcp.empty'))
          : h('div', { className: 'msm-server-list' },
              servers.map((server) => h('div', { key: server.serverName, className: 'msm-server' },
                h('span', { className: 'msm-server-dot', 'data-enabled': server.enabled || undefined, 'data-live': server.live || undefined }),
                h('div', { className: 'msm-server-main' },
                  h('div', { className: 'msm-server-line' },
                    h('span', { className: 'msm-server-name', title: server.serverName }, server.serverName),
                    h('span', { className: 'msm-server-badge', 'data-source': server.source },
                      server.source === 'user' ? t('mcp.sourceUser') : t('mcp.sourceProfile')),
                  ),
                  h('span', { className: 'msm-server-meta' }, t(countKey('mcp.tool', 'mcp.tools', server.toolCount), { count: server.toolCount })),
                ),
                h('div', { className: 'msm-server-actions' },
                  h('button', {
                    type: 'button',
                    role: 'switch',
                    'aria-checked': server.enabled,
                    className: 'msm-switch',
                    'data-on': server.enabled || undefined,
                    onClick: () => onToggle(server.serverName, !server.enabled),
                    'aria-label': t(server.enabled ? 'mcp.disable' : 'mcp.enable', { name: server.serverName }),
                    title: t(server.enabled ? 'mcp.disable' : 'mcp.enable', { name: server.serverName }),
                    disabled: busy,
                  }),
                  server.source === 'user' && h('button', {
                    type: 'button',
                    className: 'msm-icon-button msm-danger',
                    onClick: () => onRemove(server.serverName),
                    'aria-label': t('mcp.remove', { name: server.serverName }),
                    title: t('mcp.remove', { name: server.serverName }),
                    disabled: busy,
                  }, h(XIcon, { size: 12 })),
                ),
              )),
            ),
        h(McpAddForm, { t, busy, onAdd }),
      );
    }

    // ── panel root (shell.overlay entry) ────────────────────────────────────
    function ManagerPanel(props) {
      const t = makeT(props.t);
      const [open, setOpen] = react.useState(readStoredOpen);
      const [status, setStatus] = react.useState('loading');
      const [loadError, setLoadError] = react.useState(null);
      const [state, setState] = react.useState({ groups: [], mcp: [] });
      const [skills, setSkills] = react.useState([]);
      const [servers, setServers] = react.useState([]);
      const [tab, setTab] = react.useState('groups');
      const [opError, setOpError] = react.useState(null);
      const [busy, setBusy] = react.useState(false);
      const [bounds, setBounds] = react.useState(initialBounds);
      const wasOpen = react.useRef(open);

      const load = react.useCallback(async (silent) => {
        if (!silent) { setStatus('loading'); setLoadError(null); }
        try {
          const [stateValue, skillsValue, serversValue] = await Promise.all([
            rpc('manager.state.get', {}),
            rpc('manager.skills.list', {}),
            rpc('manager.mcp.list', {}),
          ]);
          setState(stateValue);
          setSkills(skillsValue.skills ?? []);
          setServers(serversValue.servers ?? []);
          if (!silent) setStatus('ready');
        } catch (error) {
          const message = errorMessage(error);
          if (silent) setOpError(message);
          else { setLoadError(message); setStatus('error'); }
        }
      }, []);

      /** Optimistic mutate: apply locally, call RPC, re-align; roll back on failure. */
      const mutate = async (method, args, optimistic) => {
        setOpError(null);
        setBusy(true);
        const prev = { state, skills, servers };
        if (optimistic !== undefined) optimistic();
        try {
          await rpc(method, args);
          await load(true);
        } catch (error) {
          setState(prev.state);
          setSkills(prev.skills);
          setServers(prev.servers);
          setOpError(errorMessage(error));
        } finally {
          setBusy(false);
        }
      };

      // operations
      const createGroup = (name) => mutate('manager.groups.create', { name });
      const deleteGroup = (id) => {
        if (!window.confirm(t('group.deleteConfirm'))) return;
        mutate('manager.groups.delete', { id }, () => {
          setState((prev) => ({ ...prev, groups: prev.groups.filter((group) => group.id !== id) }));
        });
      };
      const renameGroup = (id, name) => mutate('manager.groups.rename', { id, name }, () => {
        setState((prev) => ({ ...prev, groups: prev.groups.map((group) => (group.id === id ? { ...group, name } : group)) }));
      });
      const setGroupEnabled = (id, enabled) => mutate('manager.groups.setEnabled', { id, enabled }, () => {
        setState((prev) => ({ ...prev, groups: prev.groups.map((group) => (group.id === id ? { ...group, enabled } : group)) }));
      });
      /** Batch add/remove: ONE RPC with all names (N sequential RPCs were slow). */
      const batchGroupSkills = async (method, id, names) => {
        setOpError(null);
        setBusy(true);
        const prev = { state, skills, servers };
        try {
          await rpc(method, { id, skills: names });
          await load(true);
        } catch (error) {
          setState(prev.state);
          setSkills(prev.skills);
          setServers(prev.servers);
          setOpError(errorMessage(error));
        } finally {
          setBusy(false);
        }
      };
      const addSkills = (id, names) => batchGroupSkills('manager.groups.addSkill', id, names);
      const removeSkills = (id, names) => batchGroupSkills('manager.groups.removeSkill', id, names);
      const toggleMcp = (serverName, enabled) => mutate('manager.mcp.toggle', { serverName, enabled }, () => {
        setState((prev) => ({
          ...prev,
          mcp: prev.mcp.map((server) => (server.serverName === serverName ? { ...server, enabled } : server)),
        }));
        setServers((prev) => prev.map((server) => (server.serverName === serverName ? { ...server, enabled } : server)));
      });
      const removeMcp = (serverName) => {
        if (!window.confirm(t('mcp.removeConfirm', { name: serverName }))) return;
        mutate('manager.mcp.remove', { serverName }, () => {
          setServers((prev) => prev.filter((server) => server.serverName !== serverName));
        });
      };
      const addMcp = (input) => mutate('manager.mcp.add', input);

      // initial load
      react.useEffect(() => { load(false); }, [load]);
      // refresh when the panel re-opens (host state may have changed via tools)
      react.useEffect(() => {
        if (open && !wasOpen.current) load(true);
        wasOpen.current = open;
      }, [open, load]);
      // persist open state
      react.useEffect(() => {
        try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ open })); } catch { /* ignore */ }
      }, [open]);
      // global manager open request from the session popover
      react.useEffect(() => {
        const onOpen = (event) => {
          setOpen(true);
          const requested = event?.detail?.tab;
          if (requested === 'groups' || requested === 'mcp') setTab(requested);
        };
        window.addEventListener(OPEN_PANEL_EVENT, onOpen);
        return () => window.removeEventListener(OPEN_PANEL_EVENT, onOpen);
      }, []);

      // Measure the dock anchor ONCE on mount (no observers, no resize
      // listeners): the management icon and panel keep a fixed position for
      // the page lifetime instead of jumping when the conversation column
      // resizes or the session phase changes.
      react.useLayoutEffect(() => {
        const overlay = document.querySelector('[data-shell-overlay]');
        if (overlay === null) return;
        const conversation = document.querySelector("[data-phase='active']");
        const overlayRect = overlay.getBoundingClientRect();
        const conversationRect = conversation?.getBoundingClientRect();
        const next = {
          width: overlayRect.width,
          height: overlayRect.height,
          anchorLeft: conversationRect === undefined
            ? 0
            : Math.min(Math.max(conversationRect.left - overlayRect.left, 0), overlayRect.width),
        };
        setBounds((prev) => (prev.width === next.width && prev.height === next.height && prev.anchorLeft === next.anchorLeft ? prev : next));
      }, []);

      // wide docked mode: keep the panel floating (never mutate product layout —
      // the product owns `data-phase` lifecycle and the AppFrame grid, and any
      // padding/attribute interference caused app-wide flicker and broke
      // session transitions; the overlay layer is frame-wide and click-through
      // by default, so the panel simply floats above the conversation column).
      const compact = bounds.width <= PANEL_COMPACT_BREAKPOINT;

      if (!open) return null;

      const geometry = resolveGeometry(bounds);
      return h('aside', {
        className: 'msm-panel',
        'data-mcp-skill-manager-panel': true,
        'data-compact': compact || undefined,
        style: { left: geometry.x, top: geometry.y, width: geometry.width, height: geometry.height },
        'aria-label': t('panel.aria'),
      },
        h('header', { className: 'msm-panel-head' },
          h('span', { className: 'msm-panel-title' }, h(GearIcon, { size: 15 }), t('panel.title')),
          h('div', { className: 'msm-panel-controls' },
            h('button', {
              type: 'button',
              className: 'msm-icon-button',
              onClick: () => setOpen(false),
              'aria-label': t('panel.collapse'),
              title: t('panel.collapse'),
            }, h(ChevronIcon, { size: 12, direction: 'left' })),
          ),
        ),
        h('div', { className: 'msm-tabs', role: 'tablist' },
          h('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': tab === 'groups',
            className: 'msm-tab',
            'data-active': tab === 'groups' || undefined,
            onClick: () => setTab('groups'),
          }, t('tab.groups')),
          h('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': tab === 'mcp',
            className: 'msm-tab',
            'data-active': tab === 'mcp' || undefined,
            onClick: () => setTab('mcp'),
          }, t('tab.mcp')),
        ),
        h('div', { className: 'msm-body' },
          status === 'loading'
            ? h('div', { className: 'msm-loading', role: 'status' },
                h('span', null, t('state.loading')),
                h('div', { className: 'msm-skeleton' }),
                h('div', { className: 'msm-skeleton is-short' }),
              )
            : status === 'error'
              ? h('div', { className: 'msm-error' },
                  h('div', { className: 'msm-error-text' }, loadError),
                  h('button', { type: 'button', className: 'msm-button', onClick: () => load(false) }, t('state.retry')),
                )
              : h(react.Fragment, null,
                  opError !== null && h('div', { className: 'msm-op-error', role: 'alert' }, opError),
                  tab === 'groups'
                    ? h(GroupSection, {
                        t,
                        state,
                        skills,
                        busy,
                        onCreate: createGroup,
                        onDelete: deleteGroup,
                        onRename: renameGroup,
                        onSetEnabled: setGroupEnabled,
                        onAddSkills: addSkills,
                        onRemoveSkills: removeSkills,
                      })
                    : h(McpSection, { t, servers, busy, onToggle: toggleMcp, onRemove: removeMcp, onAdd: addMcp }),
                ),
        ),
      );
    }

    // ── per-session group popover (shell.overlay entry) ─────────────────────
    /** Overlay-relative position for a popover anchored under the header button. */
    function sessionPopoverPosition(rect) {
      if (typeof window === 'undefined' || rect === null) return null;
      const viewportWidth = Math.max(96, window.innerWidth);
      const viewportHeight = Math.max(160, window.innerHeight);
      const width = Math.max(80, Math.min(SESSION_POPOVER_WIDTH, viewportWidth - 16));
      const overlay = typeof document === 'undefined' ? null : document.querySelector('[data-shell-overlay]');
      const base = overlay === null ? null : overlay.getBoundingClientRect();
      const baseLeft = base === null ? 0 : base.left;
      const baseTop = base === null ? 0 : base.top;
      const left = Math.min(Math.max(rect.right - baseLeft - width, 8), Math.max(8, viewportWidth - width - 8));
      const top = Math.min(Math.max(rect.bottom - baseTop + 6, 8), Math.max(8, viewportHeight - 160 - 8));
      const maxHeight = Math.max(48, Math.min(viewportHeight - (baseTop + top) - 8, viewportHeight - 16));
      return { left, top, width, maxHeight };
    }

    /** Checkbox list shared by the editable and read-only popover states. */
    function sessionGroupList(t, groups, isChecked, disabled, onToggle) {
      return h('div', { className: 'msm-session-list' },
        groups.map((group) => h('label', { key: group.id, className: 'msm-session-group' },
          h('input', {
            type: 'checkbox',
            className: 'msm-group-check',
            checked: isChecked(group),
            disabled,
            'aria-label': group.name,
            onChange: () => { if (!disabled) onToggle(group.id); },
          }),
          h('span', { className: 'msm-session-group-name', title: group.name }, group.name),
          h('span', { className: 'msm-group-count' }, t(sessionMemberKey(group.skills.length), { count: group.skills.length })),
        )),
      );
    }

    function SessionGroupsPopover(props) {
      const t = makeT(props.t);
      const tRef = react.useRef(t);
      tRef.current = t;
      const [sessionId, setSessionId] = react.useState(null);
      const [position, setPosition] = react.useState(null);
      const [status, setStatus] = react.useState('idle');
      const [loadError, setLoadError] = react.useState(null);
      const [saveError, setSaveError] = react.useState(null);
      const [groups, setGroups] = react.useState([]);
      const [followGlobal, setFollowGlobal] = react.useState(true);
      const [draft, setDraft] = react.useState([]);
      const [initial, setInitial] = react.useState({ follow: true, ids: [] });
      const [busy, setBusy] = react.useState(false);
      const rootRef = react.useRef(null);
      const anchorRef = react.useRef(null);
      const anchorRectRef = react.useRef(null);
      const requestRef = react.useRef(0);
      const focusPendingRef = react.useRef(false);
      const dirtyRef = react.useRef(false);
      const statusRef = react.useRef('idle');
      const sessionIdRef = react.useRef(null);
      const dirty = sessionSelectionDirty(initial.follow, initial.ids, followGlobal, draft);

      react.useEffect(() => { statusRef.current = status; }, [status]);
      react.useEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
      react.useEffect(() => { dirtyRef.current = dirty; }, [dirty]);

      const close = react.useCallback((options = {}) => {
        const { restoreFocus = true, force = false } = options;
        if (!force && dirtyRef.current && typeof window !== 'undefined'
          && !window.confirm(tRef.current('session.discardConfirm'))) {
          return false;
        }
        const anchor = anchorRef.current;
        requestRef.current += 1;
        setStatus('idle');
        setSessionId(null);
        setPosition(null);
        setLoadError(null);
        setSaveError(null);
        setGroups([]);
        setDraft([]);
        setInitial({ follow: true, ids: [] });
        setBusy(false);
        anchorRef.current = null;
        anchorRectRef.current = null;
        focusPendingRef.current = false;
        if (restoreFocus && anchor !== null && anchor.isConnected && typeof anchor.focus === 'function') anchor.focus();
        return true;
      }, []);

      const load = react.useCallback(async (id) => {
        const token = ++requestRef.current;
        setLoadError(null);
        setSaveError(null);
        const [stateResult, sessionResult] = await Promise.allSettled([
          rpc('manager.state.get', {}),
          rpc('manager.session.get', { sessionId: id }),
        ]);
        if (token !== requestRef.current) return;
        let nextGroups = [];
        if (stateResult.status === 'fulfilled') {
          nextGroups = Array.isArray(stateResult.value?.groups) ? stateResult.value.groups : [];
          setGroups(nextGroups);
        }
        if (sessionResult.status === 'rejected') {
          if (isSessionUnavailable(sessionResult.reason, id)) {
            setStatus('unavailable');
            return;
          }
          setLoadError(errorMessage(sessionResult.reason));
          setStatus('error');
          return;
        }
        if (stateResult.status === 'rejected') {
          setLoadError(errorMessage(stateResult.reason));
          setStatus('error');
          return;
        }
        const override = normalizeOverride(sessionResult.value?.override?.enabledGroupIds ?? null, nextGroups);
        const ids = sessionOverrideDraft(override, nextGroups);
        setFollowGlobal(override === null);
        setDraft(ids);
        setInitial({ follow: override === null, ids });
        setStatus('ready');
      }, []);

      react.useEffect(() => {
        const onSession = (event) => {
          const detail = event?.detail ?? {};
          if (typeof detail.sessionId !== 'string' || detail.sessionId.length === 0) return;
          if (statusRef.current !== 'idle') {
            if (sessionIdRef.current === detail.sessionId) {
              close();
              return;
            }
            if (dirtyRef.current && typeof window !== 'undefined'
              && !window.confirm(tRef.current('session.discardConfirm'))) {
              return;
            }
            close({ force: true, restoreFocus: false });
          }
          const nextPosition = sessionPopoverPosition(detail.rect ?? null);
          if (nextPosition === null) return;
          anchorRef.current = detail.anchor ?? null;
          anchorRectRef.current = detail.rect ?? null;
          focusPendingRef.current = true;
          setSessionId(detail.sessionId);
          setPosition(nextPosition);
          setStatus('loading');
          setLoadError(null);
          setSaveError(null);
          setGroups([]);
          setBusy(false);
          void load(detail.sessionId);
        };
        window.addEventListener(SESSION_EVENT, onSession);
        return () => window.removeEventListener(SESSION_EVENT, onSession);
      }, [close, load]);

      react.useLayoutEffect(() => {
        if (status === 'idle' || position === null || !focusPendingRef.current) return;
        focusPendingRef.current = false;
        if (rootRef.current !== null) rootRef.current.focus();
      }, [status, position]);

      react.useEffect(() => {
        if (status === 'idle') return undefined;
        const onResize = () => {
          const anchor = anchorRef.current;
          const rect = anchor !== null && anchor.isConnected ? anchor.getBoundingClientRect() : anchorRectRef.current;
          if (rect === null || rect === undefined) return;
          const next = sessionPopoverPosition(rect);
          if (next !== null) setPosition(next);
        };
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
      }, [status]);

      react.useEffect(() => {
        if (status === 'idle') return undefined;
        const onPointerDown = (event) => {
          if (rootRef.current !== null && rootRef.current.contains(event.target)) return;
          if (anchorRef.current !== null && anchorRef.current.contains(event.target)) return;
          const target = event.target;
          if (target !== null && typeof target.closest === 'function'
            && target.closest('[data-mcp-skill-manager-toggle]') !== null) return;
          const closed = close({ restoreFocus: false });
          if (!closed && rootRef.current !== null) rootRef.current.focus();
        };
        const onKeyDown = (event) => { if (event.key === 'Escape') close(); };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown);
        };
      }, [status, close]);

      if (status === 'idle' || position === null) return null;

      const draftSet = new Set(draft);

      const setFollow = (next) => {
        if (next) { setFollowGlobal(true); return; }
        if (followGlobal) setDraft(globallyEnabledGroupIds(groups));
        setFollowGlobal(false);
      };

      const save = async () => {
        if (busy || sessionId === null) return;
        const token = requestRef.current;
        setBusy(true);
        setSaveError(null);
        try {
          const selection = await rpc('manager.session.set', {
            sessionId,
            enabledGroupIds: followGlobal ? null : draft,
          });
          if (token !== requestRef.current) return;
          const override = normalizeOverride(selection?.override?.enabledGroupIds ?? null, groups);
          const ids = sessionOverrideDraft(override, groups);
          setFollowGlobal(override === null);
          setDraft(ids);
          setInitial({ follow: override === null, ids });
          setLoadError(null);
          setSaveError(null);
        } catch (saveFailure) {
          if (isSessionUnavailable(saveFailure, sessionId)) { setStatus('unavailable'); return; }
          setSaveError(errorMessage(saveFailure));
        } finally {
          if (token === requestRef.current) setBusy(false);
        }
      };

      const openPanel = () => {
        if (!close()) return;
        window.dispatchEvent(new CustomEvent(OPEN_PANEL_EVENT));
      };

      return h('aside', {
        ref: rootRef,
        tabIndex: -1,
        className: 'msm-session-popover',
        style: { left: position.left, top: position.top, width: position.width, maxHeight: position.maxHeight },
        role: 'dialog',
        'aria-label': t('session.aria'),
        'data-mcp-skill-manager-session': true,
      },
        h('header', { className: 'msm-session-head' },
          h('span', { className: 'msm-panel-title' }, t('session.title')),
          h('button', {
            type: 'button',
            className: 'msm-icon-button',
            onClick: () => close(),
            'aria-label': t('session.close'),
            title: t('session.close'),
          }, h(XIcon, { size: 12 })),
        ),
        status === 'loading'
          ? h('div', { className: 'msm-session-body' },
              h('div', { className: 'msm-loading', role: 'status' }, h('span', null, t('session.loading'))),
            )
          : status === 'unavailable'
            ? h('div', { className: 'msm-session-body' },
                h('div', { className: 'msm-session-notice', role: 'status' }, t('session.unavailable')),
                groups.length > 0 && sessionGroupList(t, groups, (group) => group.enabled, true, () => {}),
                h('div', { className: 'msm-session-actions' },
                  h('button', { type: 'button', className: 'msm-button msm-button-primary', disabled: true }, t('session.save')),
                  h('button', { type: 'button', className: 'msm-button', onClick: openPanel }, t('session.openPanel')),
                ),
              )
            : status === 'error'
              ? h('div', { className: 'msm-session-body' },
                  h('div', { className: 'msm-op-error', role: 'alert' }, loadError),
                  h('div', { className: 'msm-session-actions' },
                    h('button', {
                      type: 'button',
                      className: 'msm-button',
                      onClick: () => { setStatus('loading'); setLoadError(null); void load(sessionId); },
                    }, t('session.retry')),
                    h('button', { type: 'button', className: 'msm-button', onClick: openPanel }, t('session.openPanel')),
                  ),
                )
              : h('div', { className: 'msm-session-body' },
                  h('div', { className: 'msm-session-follow' },
                    h('div', { className: 'msm-session-follow-text' },
                      h('span', { className: 'msm-session-group-name' }, t('session.follow')),
                      h('span', { className: 'msm-group-count' }, followGlobal ? t('session.followHint') : t('session.overrideHint')),
                    ),
                    h('button', {
                      type: 'button',
                      role: 'switch',
                      'aria-checked': followGlobal,
                      'aria-label': t('session.follow'),
                      className: 'msm-switch',
                      'data-on': followGlobal || undefined,
                      disabled: busy,
                      onClick: () => setFollow(!followGlobal),
                    }),
                  ),
                  groups.length === 0
                    ? h('div', { className: 'msm-empty' }, t('session.empty'))
                    : sessionGroupList(
                        t,
                        groups,
                        (group) => (followGlobal ? group.enabled : draftSet.has(group.id)),
                        followGlobal || busy,
                        (id) => setDraft(toggleGroupId(draft, id)),
                      ),
                  saveError !== null && h('div', { className: 'msm-op-error', role: 'alert' }, saveError),
                  h('div', { className: 'msm-session-actions' },
                    h('button', {
                      type: 'button',
                      className: 'msm-button msm-button-primary',
                      disabled: busy || !dirty,
                      onClick: save,
                    }, busy ? t('session.saving') : t('session.save')),
                    h('button', { type: 'button', className: 'msm-button', onClick: openPanel }, t('session.openPanel')),
                  ),
                ),
      );
    }

    /** Open the official Connectors bundle page when plugin navigation exists. */
    function openConnectorPage() {
      const navigation = clientCtx?.get('pluginNavigation');
      if (navigation !== null && navigation !== undefined && typeof navigation.openBundle === 'function') {
        navigation.openBundle(CONNECTORS_PACKAGE);
        return true;
      }
      return false;
    }

    /** Open the Plugins page list when plugin navigation exists. */
    function openPluginsPage() {
      const navigation = clientCtx?.get('pluginNavigation');
      if (navigation !== null && navigation !== undefined && typeof navigation.openList === 'function') {
        navigation.openList();
        return true;
      }
      return openConnectorPage();
    }

    // ── native settings section ───────────────────────────────────────────
    function SkillsMcpSettingsSection(props) {
      const t = makeT(props.t);
      const connectors = useConnectorPresence();
      const segmentIds = settingsSegmentIds(connectors);
      const segmentKey = segmentIds.join('|');
      const [segment, setSegment] = react.useState('groups');
      const [status, setStatus] = react.useState('loading');
      const [loadError, setLoadError] = react.useState(null);
      const [original, setOriginal] = react.useState([]);
      const [draft, setDraft] = react.useState([]);
      const [skills, setSkills] = react.useState([]);
      const [servers, setServers] = react.useState([]);
      const [busy, setBusy] = react.useState(false);
      const [opError, setOpError] = react.useState(null);
      const [newName, setNewName] = react.useState('');
      const [mcpForm, setMcpForm] = react.useState({ serverName: '', transport: 'stdio', command: '', url: '' });
      const seqRef = react.useRef(0);

      const load = react.useCallback(async () => {
        setStatus('loading');
        setLoadError(null);
        setOpError(null);
        try {
          const [stateValue, skillsValue] = await Promise.all([
            rpc('manager.state.get', {}),
            rpc('manager.skills.list', {}),
          ]);
          const next = Array.isArray(stateValue?.groups) ? stateValue.groups : [];
          setOriginal(cloneGroups(next));
          setDraft(cloneGroups(next));
          setSkills(Array.isArray(skillsValue?.skills) ? skillsValue.skills : []);
          setStatus('ready');
        } catch (error) {
          setLoadError(errorMessage(error));
          setStatus('error');
        }
      }, []);

      const loadServers = react.useCallback(async () => {
        try {
          const value = await rpc('manager.mcp.list', {});
          setServers(Array.isArray(value?.servers) ? value.servers : []);
        } catch (error) {
          setOpError(errorMessage(error));
        }
      }, []);

      react.useEffect(() => { void load(); }, [load]);
      react.useEffect(() => { if (segment === 'mcp') void loadServers(); }, [segment, loadServers]);
      react.useEffect(() => {
        if (!segmentIds.includes(segment)) setSegment('groups');
      }, [segmentKey, segment]);

      const dirty = groupsDraftDirty(original, draft);
      const invalidName = draft.some((group) => group.name.trim().length === 0);

      const updateGroup = (id, patch) => {
        setDraft((current) => current.map((group) => (group.id === id ? { ...group, ...patch } : group)));
      };
      const addGroup = () => {
        const name = newName.trim();
        if (name.length === 0) return;
        seqRef.current += 1;
        setDraft((current) => [...current, { id: `new:${seqRef.current}`, name, enabled: true, skills: [] }]);
        setNewName('');
      };
      const removeGroup = (id) => {
        if (!window.confirm(t('group.deleteConfirm'))) return;
        setDraft((current) => current.filter((group) => group.id !== id));
      };
      const toggleSkill = (groupId, skillName, checked) => {
        setDraft((current) => current.map((group) => {
          if (group.id !== groupId) return group;
          const nextSkills = checked
            ? (group.skills.includes(skillName) ? group.skills : [...group.skills, skillName])
            : group.skills.filter((name) => name !== skillName);
          return { ...group, skills: nextSkills };
        }));
      };

      const saveGroups = async () => {
        if (busy || !dirty) return;
        setBusy(true);
        setOpError(null);
        try {
          const originalById = new Map(original.map((group) => [group.id, group]));
          const kept = new Set(draft.filter((group) => !group.id.startsWith('new:')).map((group) => group.id));
          for (const group of original) {
            if (!kept.has(group.id)) await rpc('manager.groups.delete', { id: group.id });
          }
          for (const group of draft) {
            if (group.id.startsWith('new:')) {
              const created = await rpc('manager.groups.create', { name: group.name });
              const id = created.id;
              if (!group.enabled) await rpc('manager.groups.setEnabled', { id, enabled: false });
              if (group.skills.length > 0) await rpc('manager.groups.addSkill', { id, skills: group.skills });
              continue;
            }
            const before = originalById.get(group.id);
            if (before === undefined) continue;
            if (before.name !== group.name) await rpc('manager.groups.rename', { id: group.id, name: group.name });
            if (before.enabled !== group.enabled) await rpc('manager.groups.setEnabled', { id: group.id, enabled: group.enabled });
            const added = group.skills.filter((name) => !before.skills.includes(name));
            const removed = before.skills.filter((name) => !group.skills.includes(name));
            if (added.length > 0) await rpc('manager.groups.addSkill', { id: group.id, skills: added });
            if (removed.length > 0) await rpc('manager.groups.removeSkill', { id: group.id, skills: removed });
          }
          await load();
        } catch (error) {
          const message = errorMessage(error);
          await load();
          setOpError(message);
        } finally {
          setBusy(false);
        }
      };

      const discardGroups = () => {
        setDraft(cloneGroups(original));
        setOpError(null);
      };

      const toggleServer = async (server, enabled) => {
        if (busy) return;
        setBusy(true);
        setOpError(null);
        try {
          await rpc('manager.mcp.toggle', { serverName: server.serverName, enabled });
          await loadServers();
        } catch (error) {
          setOpError(errorMessage(error));
        } finally {
          setBusy(false);
        }
      };
      const removeServer = async (server) => {
        if (!window.confirm(t('mcp.removeConfirm', { name: server.serverName }))) return;
        setBusy(true);
        setOpError(null);
        try {
          await rpc('manager.mcp.remove', { serverName: server.serverName });
          await loadServers();
        } catch (error) {
          setOpError(errorMessage(error));
        } finally {
          setBusy(false);
        }
      };
      const addServer = async () => {
        const form = mcpForm;
        const name = form.serverName.trim();
        if (name.length === 0) return;
        const input = { serverName: name, transport: form.transport };
        if (form.transport === 'stdio') input.command = form.command.trim();
        else input.url = form.url.trim();
        setBusy(true);
        setOpError(null);
        try {
          await rpc('manager.mcp.add', input);
          setMcpForm({ serverName: '', transport: 'stdio', command: '', url: '' });
          await loadServers();
        } catch (error) {
          setOpError(errorMessage(error));
        } finally {
          setBusy(false);
        }
      };

      const renderGroups = () => h('div', { className: 'msm-settings-stack' },
        opError !== null ? h('p', { className: 'msm-settings-error', role: 'alert' }, opError) : null,
        h('div', { className: 'msm-settings-create' },
          h('input', {
            className: 'msm-settings-input',
            value: newName,
            placeholder: t('settings.groupName'),
            'aria-label': t('settings.groupName'),
            onChange: (event) => setNewName(event.target.value),
          }),
          h(Button, { variant: 'primary', size: 'sm', disabled: busy || newName.trim().length === 0, onClick: addGroup },
            t('settings.newGroup')),
        ),
        draft.length === 0
          ? h('p', { className: 'msm-settings-empty' }, t('settings.noGroups'))
          : draft.map((group) => h('section', { key: group.id, className: 'msm-settings-group' },
              h('div', { className: 'msm-settings-group-head' },
                h('input', {
                  className: 'msm-settings-input',
                  value: group.name,
                  'aria-label': t('settings.groupName'),
                  onChange: (event) => updateGroup(group.id, { name: event.target.value }),
                }),
                h(Switch, {
                  checked: group.enabled,
                  label: t('settings.enabled'),
                  onChange: (enabled) => updateGroup(group.id, { enabled }),
                }),
                h(Button, { variant: 'ghost', size: 'sm', disabled: busy, onClick: () => removeGroup(group.id) },
                  t('group.delete')),
              ),
              h('div', { className: 'msm-settings-members' },
                skills.length === 0
                  ? h('p', { className: 'msm-settings-empty' }, t('settings.noSkills'))
                  : skills.map((skill) => h(Checkbox, {
                      key: skill.name,
                      className: 'msm-settings-check',
                      checked: group.skills.includes(skill.name),
                      label: skill.name,
                      onChange: (checked) => toggleSkill(group.id, skill.name, checked),
                    })),
              ),
            )),
        invalidName ? h('p', { className: 'msm-settings-error', role: 'status' }, t('settings.nameRequired')) : null,
        h('div', { className: 'msm-settings-footer' },
          h(Button, { variant: 'primary', size: 'sm', disabled: busy || !dirty || invalidName, onClick: saveGroups },
            busy ? t('session.saving') : t('settings.save')),
          h(Button, { variant: 'ghost', size: 'sm', disabled: busy || !dirty, onClick: discardGroups },
            t('settings.discard')),
        ),
      );

      const renderMcp = () => h('div', { className: 'msm-settings-stack' },
        opError !== null ? h('p', { className: 'msm-settings-error', role: 'alert' }, opError) : null,
        servers.length === 0
          ? h('p', { className: 'msm-settings-empty' }, t('mcp.empty'))
          : servers.map((server) => h('div', { key: server.serverName, className: 'msm-settings-server' },
              h('div', { className: 'msm-settings-server-main' },
                h('span', { className: 'msm-settings-server-name' }, server.serverName),
                h('span', { className: 'msm-settings-server-meta' },
                  t(server.source === 'user' ? 'mcp.sourceUser' : 'mcp.sourceProfile'),
                  ' · ',
                  t(countKey('mcp.tool', 'mcp.tools', server.toolCount), { count: server.toolCount }),
                ),
              ),
              h(Switch, {
                checked: server.enabled,
                label: t(server.enabled ? 'mcp.disable' : 'mcp.enable', { name: server.serverName }),
                onChange: (enabled) => void toggleServer(server, enabled),
              }),
              h(Button, { variant: 'ghost', size: 'sm', disabled: busy || server.source !== 'user',
                onClick: () => void removeServer(server) },
                t('mcp.remove', { name: server.serverName })),
            )),
        h('div', { className: 'msm-settings-form' },
          h('input', {
            className: 'msm-settings-input',
            value: mcpForm.serverName,
            placeholder: t('mcp.formName'),
            'aria-label': t('mcp.formName'),
            onChange: (event) => setMcpForm({ ...mcpForm, serverName: event.target.value }),
          }),
          h('select', {
            className: 'msm-settings-input',
            value: mcpForm.transport,
            'aria-label': t('settings.transport'),
            onChange: (event) => setMcpForm({ ...mcpForm, transport: event.target.value }),
          },
            h('option', { value: 'stdio' }, 'stdio'),
            h('option', { value: 'streamable-http' }, 'streamable-http'),
          ),
          mcpForm.transport === 'stdio'
            ? h('input', {
                className: 'msm-settings-input',
                value: mcpForm.command,
                placeholder: t('mcp.formCommand'),
                'aria-label': t('mcp.formCommand'),
                onChange: (event) => setMcpForm({ ...mcpForm, command: event.target.value }),
              })
            : h('input', {
                className: 'msm-settings-input',
                value: mcpForm.url,
                placeholder: t('mcp.formUrl'),
                'aria-label': t('mcp.formUrl'),
                onChange: (event) => setMcpForm({ ...mcpForm, url: event.target.value }),
              }),
          h(Button, { variant: 'primary', size: 'sm', disabled: busy || mcpForm.serverName.trim().length === 0, onClick: addServer },
            t('mcp.add')),
        ),
      );

      const renderConnectors = () => h('div', { className: 'msm-settings-stack' },
        h('p', { className: 'msm-settings-note' },
          t(connectors ? 'settings.connectorsPresent' : 'settings.connectorsAbsent')),
        h(Button, { variant: 'primary', size: 'sm',
          onClick: () => { if (connectors) openConnectorPage(); else openPluginsPage(); } },
          t(connectors ? 'settings.openConnectors' : 'settings.openPlugins')),
      );

      if (status === 'loading') {
        return h('div', { className: 'msm-settings', role: 'status' }, t('state.loading'));
      }
      if (status === 'error') {
        return h('div', { className: 'msm-settings' },
          h('p', { className: 'msm-settings-error', role: 'alert' }, loadError),
          h(Button, { variant: 'primary', size: 'sm', onClick: () => void load() }, t('state.retry')),
        );
      }

      const options = segmentIds.map((id) => ({
        value: id,
        label: id === 'groups' ? t('settings.groups') : id === 'mcp' ? t('settings.mcp') : t('settings.connectors'),
      }));
      return h('div', { className: 'msm-settings' },
        h(SegmentedControl, {
          id: SETTINGS_SECTION_ID,
          value: segment,
          options,
          onChange: setSegment,
          label: t('settings.nav'),
        }),
        connectors
          ? h('div', { className: 'msm-settings-banner' },
              h('span', null, t('settings.connectorsPresent')),
              h(Button, { variant: 'ghost', size: 'sm', onClick: () => { if (!openConnectorPage()) openPluginsPage(); } },
                t('settings.openConnectors')),
            )
          : null,
        h('div', {
          id: `${SETTINGS_SECTION_ID}-${segment}-panel`,
          role: 'tabpanel',
          'aria-labelledby': `${SETTINGS_SECTION_ID}-${segment}`,
          className: 'msm-settings-panel',
        },
          segment === 'groups' ? renderGroups() : segment === 'mcp' ? renderMcp() : renderConnectors(),
        ),
      );
    }

    // ── header button and menu (conversation.session.header.actions entry) ──
    function PanelToggleButton(props) {
      const t = makeT(props.t);
      const sessionId = props.sessionId;
      const triggerRef = react.useRef(null);
      const [open, setOpen] = react.useState(false);
      const connectors = useConnectorPresence();
      if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
      const openSession = () => {
        const button = triggerRef.current;
        if (button === null) return;
        const rect = button.getBoundingClientRect();
        window.dispatchEvent(new CustomEvent(SESSION_EVENT, {
          detail: {
            sessionId,
            anchor: button,
            rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
          },
        }));
      };
      const openGlobalGroups = () => {
        window.dispatchEvent(new CustomEvent(OPEN_PANEL_EVENT, { detail: { tab: 'groups' } }));
      };
      const openConnectors = () => {
        if (!openConnectorPage()) openGlobalGroups();
      };
      const items = headerMenuActions(connectors).map((id) => ({
        id,
        label: id === 'session-groups'
          ? t('menu.sessionGroups')
          : id === 'global-groups' ? t('menu.globalGroups') : t('menu.connectors'),
      }));
      const onSelect = (id) => {
        setOpen(false);
        if (id === 'session-groups') openSession();
        else if (id === 'global-groups') openGlobalGroups();
        else if (id === 'connectors') openConnectors();
      };
      return h(react.Fragment, null,
        h(Button, {
          ref: triggerRef,
          variant: 'ghost',
          size: 'sm',
          icon: h(IconSettingsOutlineRegular, { size: 14 }),
          className: 'msm-header-trigger',
          'data-mcp-skill-manager-toggle': true,
          'aria-label': t('header.title'),
          title: t('header.title'),
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          onClick: () => setOpen((value) => !value),
        },
          h('span', { className: 'msm-toggle-label' }, t('header.label')),
          h(IconChevronDownOutlineRegular, { size: 12 }),
        ),
        h(Menu, {
          open,
          items,
          onSelect,
          onClose: () => setOpen(false),
          anchorRef: triggerRef,
          align: 'start',
          portal: true,
          autoFocus: true,
        }),
      );
    }

    const PANEL_CSS = [
      '.msm-panel{box-sizing:border-box;position:absolute;display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:color-mix(in srgb,var(--dsw-alias-bg-overlay) 30%,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13);box-shadow:var(--dsw-elevation-panel);animation:msm-panel-in .16s ease-out;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}',
      '@keyframes msm-panel-in{from{opacity:0;transform:translateY(-2px)}to{opacity:1;transform:none}}',
      '.msm-panel-head{display:flex;align-items:center;justify-content:space-between;flex:none;gap:8px;min-height:46px;padding:0 10px 0 14px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.msm-panel-title{display:inline-flex;align-items:center;gap:8px;font:var(--dsw-font-s-14);font-weight:600;color:var(--dsw-alias-label-primary);min-width:0}',
      '.msm-panel-controls{display:inline-flex;align-items:center;gap:2px;flex:none}',
      '.msm-icon-button{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;color:var(--dsw-alias-label-tertiary);background:transparent;border:0;border-radius:var(--dsw-radius-sm);cursor:pointer;transition:background-color .15s ease,color .15s ease}',
      '.msm-icon-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.msm-icon-button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.msm-icon-button:disabled{opacity:.5;cursor:not-allowed}',
      '.msm-icon-button.msm-danger:hover:not(:disabled){color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-interactive-bg-hover-danger)}',
      '.msm-tabs{display:flex;gap:2px;flex:none;margin:10px 12px 0;padding:2px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover)}',
      '.msm-tab{flex:1;height:26px;padding:0 8px;border:1px solid transparent;border-radius:calc(var(--dsw-radius-sm) - 2px);background:transparent;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-strong-12);font-weight:500;cursor:pointer;transition:background-color .15s ease,color .15s ease,border-color .15s ease}',
      '.msm-tab:hover{color:var(--dsw-alias-label-primary)}',
      '.msm-tab:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      '.msm-tab[data-active]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l1)}',
      '.msm-body{flex:1;min-height:0;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:12px}',
      '.msm-section{display:flex;flex-direction:column;gap:12px}',
      '.msm-loading,.msm-error{display:flex;flex-direction:column;align-items:center;gap:8px;padding:20px 8px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);text-align:center}',
      '.msm-skeleton{width:100%;height:10px;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-skeleton)}',
      '.msm-skeleton.is-short{width:56%}',
      '.msm-error-text{color:var(--dsw-alias-state-error-primary);line-height:18px;word-break:break-word}',
      '.msm-op-error{margin:0;padding:6px 10px;border-radius:var(--dsw-radius-sm);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 20%,transparent);color:var(--dsw-alias-state-error-primary);font:var(--dsw-font-xxs-12);line-height:18px;word-break:break-word}',
      '.msm-empty{padding:12px;border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);line-height:18px;text-align:center}',
      '.msm-create-row{display:flex;gap:6px;align-items:center;min-width:0}',
      '.msm-input{box-sizing:border-box;flex:1;min-width:0;height:28px;padding:0 8px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);font:var(--dsw-font-xxs-12);font-family:inherit;transition:border-color .15s ease}',
      '.msm-input:hover:not(:disabled){border-color:var(--dsw-alias-border-l3)}',
      '.msm-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}',
      '.msm-input:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '.msm-input::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.msm-input:disabled{opacity:.55;cursor:not-allowed}',
      '.msm-button{display:inline-flex;align-items:center;justify-content:center;flex:none;height:28px;padding:0 12px;color:var(--dsw-alias-label-primary);background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);font:var(--dsw-font-xxs-strong-12);font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .15s ease,border-color .15s ease,color .15s ease,opacity .15s ease}',
      '.msm-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.msm-button:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}',
      '.msm-button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.msm-button:disabled{opacity:.5;cursor:not-allowed}',
      '.msm-button-primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground)}',
      '.msm-button-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}',
      '.msm-button-primary:active:not(:disabled){background:var(--dsw-alias-button-primary-hover)}',
      '.msm-button-mini{height:22px;padding:0 8px;font:var(--dsw-font-xxxs-strong-11);font-weight:500;border-radius:var(--dsw-radius-xs)}',
      '.msm-button-danger{color:var(--dsw-alias-state-error-primary)}',
      '.msm-button-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}',
      '.msm-group-list{display:flex;flex-direction:column;gap:6px}',
      '.msm-group{border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);padding:8px 10px;min-width:0;transition:border-color .15s ease,background-color .15s ease}',
      '.msm-group[data-expanded]{border-color:var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 3%,var(--dsw-alias-bg-layer-1))}',
      '.msm-group-row{display:flex;align-items:center;gap:6px;min-width:0}',
      '.msm-group-main{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}',
      '.msm-group-caret{display:inline-flex;align-items:center;justify-content:center;flex:none;width:20px;height:20px;padding:0;color:var(--dsw-alias-label-tertiary);background:transparent;border:0;border-radius:var(--dsw-radius-xs);cursor:pointer;transition:background-color .15s ease,color .15s ease}',
      '.msm-group-caret:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}',
      '.msm-group-caret:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '.msm-group-check{flex:none;width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-button-primary-fill);cursor:pointer}',
      '.msm-group-check:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.msm-group-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xs-strong-13);font-weight:500;color:var(--dsw-alias-label-primary);cursor:pointer}',
      '.msm-group-name:hover{color:var(--dsw-alias-label-primary)}',
      '.msm-group-edit{width:100%;height:26px;flex:none}',
      '.msm-group-count{color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxxs-11);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.msm-group-actions{display:inline-flex;gap:2px;flex:none}',
      '.msm-detail{display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--dsw-alias-border-l1);margin-top:8px;padding-top:8px;min-width:0}',
      '.msm-detail-head{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;min-width:0}',
      '.msm-detail-label{margin:0;font:var(--dsw-font-xxxs-strong-11);font-weight:500;color:var(--dsw-alias-label-secondary);letter-spacing:.02em}',
      '.msm-bulk-actions{display:inline-flex;gap:4px;flex:none;flex-wrap:wrap}',
      '.msm-list{display:flex;flex-direction:column;gap:2px;max-height:180px;overflow-y:auto;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}',
      '.msm-list-row{display:flex;align-items:center;gap:6px;padding:4px 6px;border-radius:var(--dsw-radius-xs);cursor:pointer;transition:background-color .15s ease}',
      '.msm-list-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.msm-row-check{flex:none;width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-button-primary-fill);cursor:pointer}',
      '.msm-list-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-primary)}',
      '.msm-server-list{display:flex;flex-direction:column;gap:6px}',
      '.msm-server{display:flex;align-items:center;gap:8px;min-width:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1)}',
      '.msm-server-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}',
      '.msm-server-dot[data-enabled]{background:var(--dsw-alias-state-success-primary)}',
      '.msm-server-dot[data-live]{box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary) 22%,transparent)}',
      '.msm-server-main{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}',
      '.msm-server-line{display:flex;align-items:center;gap:6px;min-width:0}',
      '.msm-server-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxs-strong-12);font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.msm-server-badge{flex:none;padding:2px 8px;border-radius:999px;font:var(--dsw-font-xxxs-11);line-height:16px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent);color:var(--dsw-alias-label-secondary)}',
      '.msm-server-badge[data-source=user]{background:var(--dsw-alias-state-business-tertiary);color:var(--dsw-alias-state-business-primary)}',
      '.msm-server-meta{color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxxs-11);font-variant-numeric:tabular-nums}',
      '.msm-server-actions{display:inline-flex;align-items:center;gap:4px;flex:none}',
      '.msm-switch{position:relative;flex:none;width:36px;height:20px;padding:1px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-3);cursor:pointer;transition:background-color .15s ease}',
      '.msm-switch::after{content:"";display:block;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-switch-thumb);box-shadow:var(--dsw-shadow-lv1);transition:transform .15s ease}',
      '.msm-switch[data-on]{background:var(--dsw-alias-brand-primary)}',
      '.msm-switch[data-on]::after{background:var(--dsw-alias-label-primary-foreground);transform:translateX(16px)}',
      '.msm-switch:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.msm-switch:disabled{opacity:.5;cursor:not-allowed}',
      '.msm-form{display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px;min-width:0}',
      '.msm-form-row{display:flex;gap:12px;flex-wrap:wrap}',
      '.msm-radio{display:inline-flex;align-items:center;gap:6px;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.msm-radio input{margin:0;accent-color:var(--dsw-alias-button-primary-fill);cursor:pointer}',
      '.msm-toggle{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:28px;padding:4px 8px;color:var(--dsw-alias-label-tertiary);background:transparent;border:1px solid transparent;border-radius:var(--dsw-radius-sm);cursor:pointer;transition:background-color .15s ease,color .15s ease,border-color .15s ease}',
      '.msm-toggle:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}',
      '.msm-toggle:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.msm-toggle-label{font:var(--dsw-font-xxs-strong-12);font-weight:500;white-space:nowrap}',
      '.msm-session-popover{box-sizing:border-box;position:absolute;display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-panel);font:var(--dsw-font-xs-13);pointer-events:auto;z-index:1200;animation:msm-panel-in .16s ease-out}',
      '.msm-session-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:44px;padding:1px 8px 1px 14px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.msm-session-body{flex:1;min-height:0;overflow-y:auto;padding:10px 12px;display:flex;flex-direction:column;gap:10px;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}',
      '.msm-session-follow{display:flex;align-items:center;justify-content:space-between;gap:10px}',
      '.msm-session-follow-text{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.msm-session-list{display:flex;flex-direction:column;gap:2px;max-height:220px;overflow-y:auto;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}',
      '.msm-session-group{display:flex;align-items:center;gap:8px;min-width:0;padding:5px 4px;border-radius:var(--dsw-radius-xs);cursor:pointer}',
      '.msm-session-group:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.msm-session-group-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-primary)}',
      '.msm-session-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px}',
      '.msm-session-notice{padding:10px 12px;border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);line-height:18px}',
      '.msm-header-trigger{gap:6px}',
      '.msm-settings{display:flex;flex-direction:column;gap:16px;min-width:0;color:var(--dsw-alias-label-primary)}',
      '.msm-settings-panel{min-width:0}',
      '.msm-settings-stack{display:flex;flex-direction:column;gap:14px;min-width:0}',
      '.msm-settings-create{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.msm-settings-input{box-sizing:border-box;min-width:0;height:32px;padding:0 10px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);font:var(--dsw-font-xxs-12);font-family:inherit}',
      '.msm-settings-input:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '.msm-settings-input::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.msm-settings-group{display:flex;flex-direction:column;gap:10px;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1)}',
      '.msm-settings-group-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.msm-settings-group-head .msm-settings-input{flex:1;min-width:160px}',
      '.msm-settings-members{display:flex;flex-wrap:wrap;gap:8px 14px;max-height:180px;overflow-y:auto;padding-top:4px}',
      '.msm-settings-check{min-width:0}',
      '.msm-settings-footer{display:flex;justify-content:flex-end;gap:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}',
      '.msm-settings-banner{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12)}',
      '.msm-settings-empty,.msm-settings-note{margin:0;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);line-height:18px}',
      '.msm-settings-error{margin:0;color:var(--dsw-alias-state-error-primary);font:var(--dsw-font-xxs-12);line-height:18px}',
      '.msm-settings-server{display:flex;align-items:center;gap:10px;min-width:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1)}',
      '.msm-settings-server-main{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}',
      '.msm-settings-server-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxs-strong-12);font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.msm-settings-server-meta{color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxxs-11)}',
      '.msm-settings-form{display:flex;flex-wrap:wrap;gap:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}',
      '.msm-settings-form .msm-settings-input{flex:1;min-width:140px}',
      '@media (prefers-reduced-motion:reduce){.msm-panel,.msm-session-popover{animation:none}.msm-tab,.msm-button,.msm-icon-button,.msm-switch,.msm-group,.msm-list-row{transition:none}}',
    ].join('');


    // ── plugin face ─────────────────────────────────────────────────────────
    const inject = ['slots', 'locale'];

    function apply(ctx) {
      clientCtx = ctx;
      connectorPresence = createConnectorPresence(ctx);
      const slotT = (key) => ctx.locale.bind('mcp-skill-manager')(key);
      ctx.effect(() => ctx.locale.register('mcp-skill-manager', { zh, en }), 'mcp-skill-manager: dictionaries');
      ctx.effect(() => {
        if (typeof ctx.slots.subscribe !== 'function') return;
        const off = ctx.slots.subscribe('plugins.tab', () => connectorPresence.update());
        return () => { if (typeof off === 'function') off(); };
      }, 'mcp-skill-manager: connector presence');
      ctx.effect(() => {
        if (typeof document === 'undefined') return;
        const tag = document.createElement('style');
        tag.dataset.plugin = 'dsh-skills-mcp-group-manager';
        tag.dataset.pluginCss = 'dsh-skills-mcp-group-manager/panel.css';
        tag.textContent = PANEL_CSS;
        document.head.appendChild(tag);
        return () => { tag.remove(); };
      }, 'mcp-skill-manager: styles');
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'mcp-skill-manager-panel',
        order: 70,
        label: () => slotT('panel.title'),
        locale: 'mcp-skill-manager',
      }, ManagerPanel));
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'mcp-skill-manager-session-popover',
        order: 71,
        label: () => slotT('session.title'),
        locale: 'mcp-skill-manager',
      }, SessionGroupsPopover));
      ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
        name: 'conversation.session.header.actions',
        id: 'mcp-skill-manager-toggle',
        order: 10,
        label: () => slotT('header.label'),
        locale: 'mcp-skill-manager',
      }, PanelToggleButton));
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: SETTINGS_SECTION_ID,
        order: 40,
        label: () => slotT('settings.nav'),
        locale: 'mcp-skill-manager',
      }, SkillsMcpSettingsSection));
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: SETTINGS_SECTION_ID,
      }, ({ size }) => h(IconSettingsOutlineRegular, { size })));
    }

    exports.apply = apply;
    exports.inject = inject;
    // Pure selection logic, exported for unit tests (the browser runtime
    // ignores this extra export).
    exports.__logic = {
      filterCandidates,
      filterMembers,
      toggleInSet,
      selectAllFiltered,
      clearAllFiltered,
      toggleAllMembers,
      addSelectedToGroup,
      removeSelectedFromGroup,
      normalizeOverride,
      sessionOverrideDraft,
      isSessionUnavailable,
      toggleGroupId,
      sessionMemberKey,
      sessionSelectionDirty,
      rpcFailure,
      hasConnectorTab,
      headerMenuActions,
      settingsSegmentIds,
      countKey,
      groupsDraftDirty,
    };
    return module.exports;
  },
});
