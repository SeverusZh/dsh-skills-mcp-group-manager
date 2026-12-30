/**
 * dsh-mcp-skill-manager — client half (browser).
 *
 * A bundle-plugin client half: a classic script in the client-modules format
 * (`window.__ModuleLoader__.load({ id, factory })`). The factory is CJS-style
 * and may require only platform seed words (`react`, `react/jsx-runtime`,
 * `@deepseek-ai/dsh-client-ui-primitives/client`); everything else is self-contained.
 * The exports are the Cordis plugin face: `{ apply, inject }`.
 *
 * UI: a centered manager window registered in the additive `shell.overlay`
 * slot (root scope) and opened through a window event, a settings section for
 * global group/MCP/connector management, and two native `Button` + dialog
 * entries: a header action and the new-session `conversation.hero.options`
 * entry. The manager window and the settings section use the draft model: open
 * reloads the host snapshot, edits stay local, save writes the diff through
 * the existing RPC methods, discard reloads. Both session entries share one
 * checkbox-row component and one selection writer for per-session group
 * overrides. All surfaces call the host RPC route
 * `POST /plugins/dsh-mcp-skill-manager/rpc` (bundle plugins have no
 * `harness.handle`/`host.call`; the host serves the same business logic over
 * one JSON POST route with body { method, args } → { ok, value } | { ok: false,
 * error }).
 *
 * Navigation: opening the official Connectors tab needs the Plugins page
 * store because `pluginNavigation` only opens the bundle list or one bundle;
 * `openConnectorsTab` prefers a future `openTab`, falls back to the page
 * store's `setTab`, then to clicking the labeled tab once the page renders.
 *
 * Lifecycle: every side effect is fiber-scoped — locale dictionaries and the
 * stylesheet are installed through ctx.effect (disposed on unload), slot
 * registrations go through ctx.slots.inject/register (fiber-owned), and all
 * component effects (event listeners, loads) return cleanups. No live data is
 * serialized: only plain JSON from the RPC route.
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
      SegmentedControl,
      SegmentedTabs,
      Switch,
      Checkbox,
      Input,
      Modal,
      IconSettingsOutlineRegular,
      IconChevronDownOutlineRegular,
      IconCloseOutlineRegular,
      IconEditOutlineRegular,
      IconSearchOutlineRegular,
      IconPlusOutlineRegular,
      IconTrashOutlineRegular,
      useDismissOnOutsidePointer,
    } = primitives;

    // ── constants ──────────────────────────────────────────────────────────
    const OPEN_PANEL_EVENT = 'mcp-skill-manager:open-panel';
    const SETTINGS_SECTION_ID = 'skills-mcp';
    const CONNECTORS_TAB_ID = 'connectors';
    const DIALOG_ID = 'msm-manager';
    let sessionPopoverSeq = 0;
    let newGroupSeq = 0;
    const RPC_PATH = '/plugins/dsh-skills-mcp-group-manager/rpc';
    const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

    // ── dictionaries ────────────────────────────────────────────────────────
    const zh = {
      'panel.title': 'Skills & MCP 管理',
      'panel.close': '关闭',
      'badge.aria': '打开 MCP 与 Skills 管理面板',
      'badge.title': 'MCP 与 Skills 管理',
      'badge.label': '管理',
      'toggle.aria': '打开当前会话的分组选择',
      'toggle.title': '当前会话的技能分组',
      'toggle.label': '会话分组',
      'header.label': 'Skills & MCP',
      'header.title': 'Skills & MCP',
      'menu.sessionGroups': '会话Skills分组',
      'menu.globalGroups': '全局分组管理',
      'menu.connectors': '连接器',
      'hero.groups': 'Skills',
      'hero.title': '会话Skills分组',
      'tab.groups': '分组',
      'tab.mcp': 'MCP',
      'dialog.tabsLabel': '管理范围',
      'dialog.searchGroups': '搜索分组…',
      'dialog.searchServers': '搜索 MCP 服务器…',
      'dialog.noGroupMatch': '没有匹配的分组。',
      'dialog.noServerMatch': '没有匹配的服务器。',
      'dialog.newGroup': '新分组 {count}',
      'dialog.deleteGroupShort': '删除该分组？',
      'dialog.deleteServerConfirm': '删除 MCP 服务器「{name}」？',
      'dialog.confirmDelete': '删除',
      'dialog.cancel': '取消',
      'dialog.dirty': '有未保存的改动',
      'dialog.emptyDetail': '选择一个分组查看详情。',
      'dialog.emptyDetailNoGroups': '还没有分组，先点击“新建”创建分组。',
      'dialog.groupsLabel': '分组列表',
      'dialog.serversLabel': 'MCP 服务器',
      'dialog.connectorsUnavailable': '无法打开插件页的连接器标签。',
      'state.loading': '加载中…',
      'state.retry': '重试',
      'group.create': '新建',
      'group.empty': '还没有分组。创建一个分组并加入技能，即可控制注入到会话的技能目录。',
      'group.member': '{count} 个技能',
      'group.members': '{count} 个技能',
      'group.rename': '重命名',
      'group.delete': '删除分组',
      'group.enable': '启用分组 {name}',
      'group.disable': '停用分组 {name}',
      'group.selectAll': '全选',
      'group.deselectAll': '全不选',
      'group.removeSelected': '移除选中({count})',
      'group.addSelected': '添加选中({count})',
      'group.membersLabel': '成员技能',
      'group.memberSearchPlaceholder': '搜索成员…',
      'group.noMembers': '该分组还没有成员技能。',
      'group.pickerLabel': '添加技能',
      'group.searchPlaceholder': '搜索技能…',
      'group.noMatch': '没有匹配的技能。',
      'group.allAdded': '全部技能已加入该分组。',
      'mcp.empty': '没有 MCP 服务器。',
      'mcp.sourceUser': '用户',
      'mcp.sourceProfile': '配置',
      'mcp.tools': '{count} 个工具',
      'mcp.enable': '启用 {name}',
      'mcp.disable': '停用 {name}',
      'mcp.remove': '删除 {name}',
      'mcp.importConnector': '导入官方连接器',
      'mcp.importConnectorTitle': '导入到官方连接器配置',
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
      'settings.discard': '放弃',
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
      'panel.close': 'Close',
      'badge.aria': 'Open the MCP & Skills manager panel',
      'badge.title': 'MCP & Skills manager',
      'badge.label': 'Manage',
      'toggle.aria': 'Open the skill-group selection for this session',
      'toggle.title': 'Skill groups for this session',
      'toggle.label': 'Session groups',
      'header.label': 'Skills & MCP',
      'header.title': 'Skills & MCP',
      'menu.sessionGroups': 'Session skills groups',
      'menu.globalGroups': 'Global group management',
      'menu.connectors': 'Connectors',
      'hero.groups': 'Skills',
      'hero.title': 'Session skills groups',
      'tab.groups': 'Groups',
      'tab.mcp': 'MCP',
      'dialog.tabsLabel': 'Management scope',
      'dialog.searchGroups': 'Search groups…',
      'dialog.searchServers': 'Search MCP servers…',
      'dialog.noGroupMatch': 'No matching groups.',
      'dialog.noServerMatch': 'No matching servers.',
      'dialog.newGroup': 'New group {count}',
      'dialog.deleteGroupShort': 'Delete this group?',
      'dialog.deleteServerConfirm': 'Remove MCP server "{name}"?',
      'dialog.confirmDelete': 'Delete',
      'dialog.cancel': 'Cancel',
      'dialog.dirty': 'Unsaved changes',
      'dialog.emptyDetail': 'Select a group to see its details.',
      'dialog.emptyDetailNoGroups': 'No groups yet. Click "New group" to create one.',
      'dialog.groupsLabel': 'Group list',
      'dialog.serversLabel': 'MCP servers',
      'dialog.connectorsUnavailable': 'Could not open the Connectors tab on the Plugins page.',
      'state.loading': 'Loading…',
      'state.retry': 'Retry',
      'group.create': 'Create',
      'group.empty': 'No groups yet. Create a group and add skills to control which skills are injected into sessions.',
      'group.member': '{count} skill',
      'group.members': '{count} skills',
      'group.rename': 'Rename',
      'group.delete': 'Delete group',
      'group.enable': 'Enable group {name}',
      'group.disable': 'Disable group {name}',
      'group.selectAll': 'Select all',
      'group.deselectAll': 'Deselect all',
      'group.removeSelected': 'Remove selected ({count})',
      'group.addSelected': 'Add selected ({count})',
      'group.membersLabel': 'Member skills',
      'group.memberSearchPlaceholder': 'Search members…',
      'group.noMembers': 'This group has no member skills yet.',
      'group.pickerLabel': 'Add skills',
      'group.searchPlaceholder': 'Search skills…',
      'group.noMatch': 'No matching skills.',
      'group.allAdded': 'All skills are already in this group.',
      'mcp.empty': 'No MCP servers.',
      'mcp.sourceUser': 'user',
      'mcp.sourceProfile': 'profile',
      'mcp.tools': '{count} tools',
      'mcp.enable': 'Enable {name}',
      'mcp.disable': 'Disable {name}',
      'mcp.remove': 'Remove {name}',
      'mcp.importConnector': 'Import to Connectors',
      'mcp.importConnectorTitle': 'Import into the official Connectors configuration',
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
    /** Which route can open the Plugins page's Connectors tab. */
    function connectorsNavigationPlan(input) {
      if (input === null || typeof input !== 'object') return 'none';
      if (input.hasOpenTab === true) return 'open-tab';
      if (input.hasOpenList === true && input.hasPageStore === true) return 'page-store';
      if (input.hasOpenList === true && input.hasTabLabel === true) return 'dom-tab';
      return 'none';
    }
    /** Header popover action ids for the current connector availability. */
    function popoverActionIds(hasConnectors) {
      const actions = ['global-groups'];
      if (hasConnectors) actions.push('connectors');
      return actions;
    }
    /** Open the centered manager on its groups tab and remember the trigger for focus return. */
    function openGlobalGroups(trigger) {
      window.dispatchEvent(new CustomEvent(OPEN_PANEL_EVENT, { detail: { tab: 'groups', trigger } }));
    }
    /** Footer actions shared by the header and new-session popovers. */
    function sessionPopoverActions(t, hasConnectors) {
      return popoverActionIds(hasConnectors).map((id) => ({
        id,
        label: t(id === 'connectors' ? 'menu.connectors' : 'menu.globalGroups'),
        onSelect: id === 'connectors'
          ? (trigger) => { if (!openConnectorsTab()) openGlobalGroups(trigger); }
          : openGlobalGroups,
      }));
    }
    /** Visible settings segments: MCP yields to the official Connectors tab when present. */
    function settingsSegmentIds(hasConnectors) {
      return hasConnectors ? ['groups', 'connectors'] : ['groups', 'mcp', 'connectors'];
    }
    /** Whether a server can be imported into the official Connectors plugin. */
    function isImportableMcp(server, connectors) {
      return connectors === true && server?.source === 'user';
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
    /**
     * Diff a group draft against the loaded snapshot: deletions by host id,
     * creations from `new:` ids, and per-group updates with skill deltas.
     */
    function groupDraftOperations(original, draft) {
      const kept = new Set(draft.filter((group) => !String(group.id).startsWith('new:')).map((group) => group.id));
      const deletions = original.filter((group) => !kept.has(group.id)).map((group) => group.id);
      const creations = draft
        .filter((group) => String(group.id).startsWith('new:'))
        .map((group) => ({ name: group.name.trim(), enabled: group.enabled !== false, skills: [...group.skills] }));
      const originalById = new Map(original.map((group) => [group.id, group]));
      const updates = [];
      for (const group of draft) {
        if (String(group.id).startsWith('new:')) continue;
        const before = originalById.get(group.id);
        if (before === undefined) continue;
        const name = group.name.trim();
        const update = { id: group.id };
        if (name !== before.name) update.name = name;
        if (group.enabled !== before.enabled) update.enabled = group.enabled;
        const addSkills = group.skills.filter((skill) => !before.skills.includes(skill));
        const removeSkills = before.skills.filter((skill) => !group.skills.includes(skill));
        if (addSkills.length > 0) update.addSkills = addSkills;
        if (removeSkills.length > 0) update.removeSkills = removeSkills;
        if (update.name !== undefined || update.enabled !== undefined
          || update.addSkills !== undefined || update.removeSkills !== undefined) updates.push(update);
      }
      return { deletions, creations, updates };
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


    // ── selection logic (pure; exported as __logic for unit tests) ─────────
    /** Skills matching a query by name or description, in the given order. */
    function filterSkillRows(skills, query) {
      const q = query.trim().toLowerCase();
      if (q.length === 0) return skills;
      return skills.filter((skill) => skill.name.toLowerCase().includes(q)
        || (skill.description ?? '').toLowerCase().includes(q));
    }
    /** Filter the group rail by name (case-insensitive). */
    function filterGroupRows(groups, query) {
      const q = query.trim().toLowerCase();
      if (q.length === 0) return groups;
      return groups.filter((group) => group.name.toLowerCase().includes(q));
    }
    /** Candidates for the picker: not already members, matching the query. */
    function filterCandidates(skills, members, query) {
      return filterSkillRows(skills.filter((skill) => !members.includes(skill.name)), query);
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
    /** The follow/override view of a session: null inherits the global enabled set. */
    function sessionSelectionView(override, groups) {
      const followGlobal = override === null || override === undefined;
      const selected = followGlobal
        ? globallyEnabledGroupIds(groups)
        : (normalizeOverride(override, groups) ?? []);
      return { followGlobal, selected };
    }
    /** Payload for manager.session.set: null inherits, an array overrides. */
    function sessionOverridePayload(followGlobal, selected) {
      return followGlobal ? null : [...selected];
    }
    /** An empty pending state for a failed or session-less selection write. */
    function clearPendingSelection() {
      return { active: false, selection: null, sessionId: null, retried: false };
    }
    /** Remember a selection that could not be written yet. */
    function stagePendingSelection(_state, sessionId, selection) {
      return {
        active: true,
        selection,
        sessionId: typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null,
        retried: false,
      };
    }
    /** Whether a pending selection can retry once for the current session id. */
    function pendingSelectionReady(state, sessionId) {
      if (state === null || typeof state !== 'object' || state.active !== true || state.retried === true) return false;
      if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
      return state.sessionId === null || state.sessionId !== sessionId;
    }
    /** Mark the one allowed retry as spent. */
    function markPendingRetried(state) {
      return { ...state, retried: true };
    }
    /** Focus the first interactive control in a popover, or the panel itself. */
    function focusFirstInPanel(panel) {
      if (panel === null || panel === undefined) return false;
      const selector = 'input:not(:disabled), button:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
      const target = panel.querySelector(selector) ?? panel;
      if (target === null || target === undefined || typeof target.focus !== 'function') return false;
      target.focus();
      return true;
    }
    /** Return focus to a popover trigger when it is still attached. */
    function returnFocusTo(trigger) {
      if (trigger === null || trigger === undefined || typeof trigger.focus !== 'function') return false;
      trigger.focus();
      return true;
    }
    /** Close a popover on Escape; other keys keep their native behavior. */
    function handlePopoverKeydown(event, close) {
      if (event.key !== 'Escape') return false;
      event.preventDefault();
      close();
      return true;
    }
    /** Compute the final clamped popover rect for narrow viewports. */
    function clampPopoverLayout({ viewportWidth, viewportHeight, panelHeight, triggerLeft, triggerTop, triggerBottom }) {
      const margin = 8;
      const gap = 6;
      const width = Math.min(320, Math.max(0, viewportWidth - 16));
      const left = Math.min(Math.max(triggerLeft, margin), Math.max(margin, viewportWidth - width - margin));
      const below = triggerBottom + gap;
      const above = triggerTop - panelHeight - gap;
      const maxTop = Math.max(margin, viewportHeight - panelHeight - margin);
      const top = below + panelHeight <= viewportHeight - margin
        ? below
        : above >= margin ? above : below;
      return { left, top: Math.min(Math.max(top, margin), maxTop), width };
    }
    /** Close the popover when focus moves outside both it and its trigger. */
    function shouldCloseOnFocusLeave(panel, trigger, next) {
      if (next === null || next === undefined) return true;
      if (panel !== null && panel !== undefined && typeof panel.contains === 'function' && panel.contains(next)) return false;
      if (trigger !== null && trigger !== undefined && typeof trigger.contains === 'function' && trigger.contains(next)) return false;
      return true;
    }
    /** Restore the last row after a write only when focus left the dialog. */
    function shouldRestoreRowFocus(panel, active, lastRow) {
      if (panel === null || panel === undefined) return false;
      if (active !== null && active !== undefined
        && typeof panel.contains === 'function' && panel.contains(active)) return false;
      return lastRow !== null && lastRow !== undefined && lastRow.isConnected === true;
    }
    /** Close an owning modal before running the navigation it would cover. */
    function closeThenNavigate(close, navigate) {
      if (typeof close === 'function') close();
      navigate();
    }
    /** Close a popover before its footer action runs, without returning focus to the trigger. */
    function runPopoverAction(dismiss, action, trigger) {
      dismiss();
      action(trigger);
    }

    // ── group manager surfaces ─────────────────────────────────────────────
    /** One rail row: enable checkbox, selection button, edit and delete entries. */
    function GroupRailRow({ t, group, selected, busy, confirming, onSelect, onToggle, onAskDelete, onCancelDelete, onDelete }) {
      const count = group.skills.length;
      return h('div', { className: 'msm-rail-row', 'data-selected': selected || undefined },
        h(Checkbox, {
          className: 'msm-rail-check',
          checked: group.enabled,
          disabled: busy,
          label: group.name,
          title: t(group.enabled ? 'group.disable' : 'group.enable', { name: group.name }),
          onChange: (checked) => onToggle(checked),
        }),
        confirming
          ? h('div', { className: 'msm-rail-confirm' },
              h('span', { className: 'msm-rail-confirm-text' }, t('dialog.deleteGroupShort')),
              h('div', { className: 'msm-rail-confirm-actions' },
                h(Button, { variant: 'primary', size: 'sm', className: 'msm-rail-confirm-button', disabled: busy, onClick: onDelete },
                  t('dialog.confirmDelete')),
                h(Button, { variant: 'ghost', size: 'sm', className: 'msm-rail-confirm-button', disabled: busy, onClick: onCancelDelete },
                  t('dialog.cancel')),
              ),
            )
          : h(react.Fragment, null,
              h('button', {
                type: 'button',
                className: 'msm-rail-main',
                'aria-pressed': selected,
                title: group.name,
                onClick: onSelect,
              },
                h('span', { className: 'msm-rail-name' }, group.name),
                h('span', { className: 'msm-rail-count' }, t(countKey('group.member', 'group.members', count), { count })),
              ),
              h('div', { className: 'msm-rail-actions' },
                h(Button, {
                  variant: 'ghost',
                  size: 'sm',
                  className: 'msm-rail-action',
                  'aria-label': t('group.rename'),
                  title: t('group.rename'),
                  disabled: busy,
                  onClick: onSelect,
                }, h(IconEditOutlineRegular, { size: 13 })),
                h(Button, {
                  variant: 'ghost',
                  size: 'sm',
                  className: 'msm-rail-action msm-rail-danger',
                  'aria-label': t('group.delete'),
                  title: t('group.delete'),
                  disabled: busy,
                  onClick: onAskDelete,
                }, h(IconTrashOutlineRegular, { size: 13 })),
              ),
            ),
      );
    }

    /** The left rail: filtered group rows with inline delete confirmation. */
    function GroupRail({ t, groups, selectedId, busy, query, onSelect, onToggle, onDelete }) {
      const [confirmingId, setConfirmingId] = react.useState(null);
      react.useEffect(() => {
        if (confirmingId !== null && !groups.some((group) => group.id === confirmingId)) setConfirmingId(null);
      }, [groups, confirmingId]);
      const visible = filterGroupRows(groups, query);
      return h('div', { className: 'msm-dialog-rail', role: 'group', 'aria-label': t('dialog.groupsLabel') },
        groups.length === 0
          ? h('p', { className: 'msm-rail-empty' }, t('group.empty'))
          : visible.length === 0
            ? h('p', { className: 'msm-rail-empty' }, t('dialog.noGroupMatch'))
            : visible.map((group) => h(GroupRailRow, {
                key: group.id,
                t,
                group,
                selected: group.id === selectedId,
                busy,
                confirming: confirmingId === group.id,
                onSelect: () => { setConfirmingId(null); onSelect(group.id); },
                onToggle: (enabled) => onToggle(group.id, enabled),
                onAskDelete: () => setConfirmingId(group.id),
                onCancelDelete: () => setConfirmingId(null),
                onDelete: () => { setConfirmingId(null); onDelete(group.id); },
              })),
      );
    }

    /** One searchable skill checklist with bulk selection and a batch action. */
    function SkillSection({ t, title, items, selected, busy, emptyText, searchPlaceholder, submitLabel, submitDisabled, onToggle, onSelectAll, onDeselectAll, onCommit }) {
      const [query, setQuery] = react.useState('');
      const visible = filterSkillRows(items, query);
      return h('section', { className: 'msm-section' },
        h('div', { className: 'msm-section-head' },
          h('h3', { className: 'msm-section-title' }, title),
          h('span', { className: 'msm-section-count' }, String(items.length)),
          h('div', { className: 'msm-section-actions' },
            h(Button, { variant: 'ghost', size: 'sm', disabled: busy || visible.length === 0, onClick: () => onSelectAll(visible) },
              t('group.selectAll')),
            h(Button, { variant: 'ghost', size: 'sm', disabled: busy || selected.size === 0, onClick: () => onDeselectAll(visible) },
              t('group.deselectAll')),
            h(Button, { variant: 'primary', size: 'sm', disabled: busy || submitDisabled, onClick: onCommit }, submitLabel),
          ),
        ),
        h(Input, {
          className: 'msm-section-search',
          icon: h(IconSearchOutlineRegular, { size: 14 }),
          value: query,
          placeholder: searchPlaceholder,
          'aria-label': searchPlaceholder,
          disabled: busy,
          onChange: (event) => setQuery(event.target.value),
        }),
        items.length === 0
          ? h('p', { className: 'msm-section-empty' }, emptyText)
          : visible.length === 0
            ? h('p', { className: 'msm-section-empty' }, t('group.noMatch'))
            : h('div', { className: 'msm-check-list' },
                visible.map((item) => h(Checkbox, {
                  key: item.name,
                  className: 'msm-check-row',
                  checked: selected.has(item.name),
                  disabled: busy,
                  label: item.name,
                  title: item.description,
                  onChange: () => onToggle(item.name),
                })),
              ),
      );
    }

    /** The right pane: name, enabled switch, member and candidate multi-select. */
    function GroupEditor({ t, group, skills, busy, onRename, onSetEnabled, onAddSkills, onRemoveSkills }) {
      const [removing, setRemoving] = react.useState(() => new Set());
      const [picked, setPicked] = react.useState(() => new Set());
      const descriptionByName = new Map(skills.map((skill) => [skill.name, skill.description]));
      const members = group.skills.map((name) => ({ name, description: descriptionByName.get(name) }));
      const candidates = filterCandidates(skills, group.skills, '');
      return h('div', { className: 'msm-dialog-detail' },
        h('div', { className: 'msm-detail-head' },
          h(Input, {
            className: 'msm-detail-name',
            value: group.name,
            'aria-label': t('settings.groupName'),
            placeholder: t('settings.groupName'),
            disabled: busy,
            onChange: (event) => onRename(event.target.value),
          }),
          h(Switch, { checked: group.enabled, label: t('settings.enabled'), disabled: busy, onChange: onSetEnabled }),
        ),
        h(SkillSection, {
          t,
          title: t('group.membersLabel'),
          items: members,
          selected: removing,
          busy,
          emptyText: t('group.noMembers'),
          searchPlaceholder: t('group.memberSearchPlaceholder'),
          submitLabel: t('group.removeSelected', { count: removing.size }),
          submitDisabled: removing.size === 0,
          onToggle: (name) => setRemoving((current) => toggleInSet(current, name)),
          onSelectAll: (visible) => setRemoving((current) => selectAllFiltered(visible, current)),
          onDeselectAll: (visible) => setRemoving((current) => clearAllFiltered(visible, current)),
          onCommit: () => { onRemoveSkills([...removing]); setRemoving(new Set()); },
        }),
        h(SkillSection, {
          t,
          title: t('group.pickerLabel'),
          items: candidates,
          selected: picked,
          busy,
          emptyText: t('group.allAdded'),
          searchPlaceholder: t('group.searchPlaceholder'),
          submitLabel: t('group.addSelected', { count: picked.size }),
          submitDisabled: picked.size === 0,
          onToggle: (name) => setPicked((current) => toggleInSet(current, name)),
          onSelectAll: (visible) => setPicked((current) => selectAllFiltered(visible, current)),
          onDeselectAll: (visible) => setPicked((current) => clearAllFiltered(visible, current)),
          onCommit: () => { onAddSkills([...picked]); setPicked(new Set()); },
        }),
      );
    }

    /** The MCP tab: searchable servers with inline removal, and the add form. */
    function McpPane({ t, servers, busy, query, connectors, onImport, onToggle, onRemove, onAdd }) {
      const [serverName, setServerName] = react.useState('');
      const [transport, setTransport] = react.useState('stdio');
      const [command, setCommand] = react.useState('');
      const [args, setArgs] = react.useState('');
      const [url, setUrl] = react.useState('');
      const [formError, setFormError] = react.useState(null);
      const [confirming, setConfirming] = react.useState(null);
      const q = query.trim().toLowerCase();
      const visible = q.length === 0 ? servers : servers.filter((server) => server.serverName.toLowerCase().includes(q));
      const submit = async () => {
        const name = serverName.trim();
        if (!SERVER_NAME_PATTERN.test(name)) { setFormError(t('mcp.formErrorName')); return; }
        let input;
        if (transport === 'stdio') {
          if (command.trim().length === 0) { setFormError(t('mcp.formErrorCommand')); return; }
          input = { serverName: name, transport, command: command.trim(), args: args.split(/\s+/).filter((part) => part.length > 0) };
        } else {
          if (url.trim().length === 0) { setFormError(t('mcp.formErrorUrl')); return; }
          input = { serverName: name, transport, url: url.trim() };
        }
        setFormError(null);
        if (!(await onAdd(input))) return;
        setServerName('');
        setCommand('');
        setArgs('');
        setUrl('');
      };
      return h('div', { className: 'msm-dialog-mcp' },
        h('section', { className: 'msm-section' },
          h('h3', { className: 'msm-section-title' }, t('dialog.serversLabel')),
          servers.length === 0
            ? h('p', { className: 'msm-section-empty' }, t('mcp.empty'))
            : visible.length === 0
              ? h('p', { className: 'msm-section-empty' }, t('dialog.noServerMatch'))
              : h('div', { className: 'msm-server-list' },
                  visible.map((server) => h('div', { key: server.serverName, className: 'msm-server-row' },
                    h('div', { className: 'msm-server-main' },
                      h('span', { className: 'msm-server-name', title: server.serverName }, server.serverName),
                      h('span', { className: 'msm-server-meta' },
                        t(server.source === 'user' ? 'mcp.sourceUser' : 'mcp.sourceProfile'),
                        ' · ',
                        t(countKey('mcp.tool', 'mcp.tools', server.toolCount), { count: server.toolCount }),
                      ),
                    ),
                    confirming === server.serverName
                      ? h('div', { className: 'msm-inline-confirm' },
                          h('span', { className: 'msm-inline-confirm-text' }, t('dialog.deleteServerConfirm', { name: server.serverName })),
                          h(Button, { variant: 'primary', size: 'sm', disabled: busy,
                            onClick: () => { setConfirming(null); onRemove(server); } }, t('dialog.confirmDelete')),
                          h(Button, { variant: 'ghost', size: 'sm', disabled: busy, onClick: () => setConfirming(null) },
                            t('dialog.cancel')),
                        )
                      : h(react.Fragment, null,
                          isImportableMcp(server, connectors)
                            ? h(Button, {
                                variant: 'ghost',
                                size: 'sm',
                                className: 'msm-import-connector',
                                title: t('mcp.importConnectorTitle'),
                                disabled: busy,
                                onClick: () => onImport(server),
                              }, t('mcp.importConnector'))
                            : null,
                          h(Switch, {
                            checked: server.enabled,
                            label: t(server.enabled ? 'mcp.disable' : 'mcp.enable', { name: server.serverName }),
                            disabled: busy,
                            onChange: (enabled) => onToggle(server, enabled),
                          }),
                          server.source === 'user'
                            ? h(Button, {
                                variant: 'ghost',
                                size: 'sm',
                                className: 'msm-rail-action msm-rail-danger',
                                'aria-label': t('mcp.remove', { name: server.serverName }),
                                title: t('mcp.remove', { name: server.serverName }),
                                disabled: busy,
                                onClick: () => setConfirming(server.serverName),
                              }, h(IconTrashOutlineRegular, { size: 13 }))
                            : null,
                        ),
                  )),
                ),
        ),
        h('section', { className: 'msm-section' },
          h('h3', { className: 'msm-section-title' }, t('mcp.addTitle')),
          h('div', { className: 'msm-form-row' },
            h(Input, {
              className: 'msm-form-name',
              value: serverName,
              placeholder: t('mcp.formName'),
              'aria-label': t('mcp.formName'),
              disabled: busy,
              onChange: (event) => setServerName(event.target.value),
            }),
            h(SegmentedControl, {
              id: 'msm-mcp-transport',
              value: transport,
              label: t('settings.transport'),
              options: [
                { value: 'stdio', label: 'stdio' },
                { value: 'streamable-http', label: 'streamable-http' },
              ],
              onChange: setTransport,
            }),
          ),
          transport === 'stdio'
            ? h('div', { id: 'msm-mcp-transport-stdio-panel', role: 'tabpanel', 'aria-labelledby': 'msm-mcp-transport-stdio', className: 'msm-form-fields' },
                h(Input, {
                  className: 'msm-form-field',
                  value: command,
                  placeholder: t('mcp.formCommand'),
                  'aria-label': t('mcp.formCommand'),
                  disabled: busy,
                  onChange: (event) => setCommand(event.target.value),
                }),
                h(Input, {
                  className: 'msm-form-field',
                  value: args,
                  placeholder: t('mcp.formArgs'),
                  'aria-label': t('mcp.formArgs'),
                  disabled: busy,
                  onChange: (event) => setArgs(event.target.value),
                }),
              )
            : h('div', { id: 'msm-mcp-transport-streamable-http-panel', role: 'tabpanel', 'aria-labelledby': 'msm-mcp-transport-streamable-http', className: 'msm-form-fields' },
                h(Input, {
                  className: 'msm-form-field',
                  value: url,
                  placeholder: t('mcp.formUrl'),
                  'aria-label': t('mcp.formUrl'),
                  disabled: busy,
                  onChange: (event) => setUrl(event.target.value),
                }),
              ),
          formError !== null ? h('p', { className: 'msm-section-error', role: 'alert' }, formError) : null,
          h('Button', {
            variant: 'primary',
            size: 'sm',
            className: 'msm-form-submit',
            disabled: busy || serverName.trim().length === 0,
            onClick: () => { void submit(); },
          }, t('mcp.add')),
        ),
      );
    }

    // ── manager dialog (shell.overlay entry) ───────────────────────────────
    /** Mount the manager dialog and open it from the header menu channel. */
    function ManagerDialogHost(props) {
      const t = makeT(props.t);
      const [open, setOpen] = react.useState(false);
      const [tab, setTab] = react.useState('groups');
      const returnFocusRef = react.useRef(null);
      const close = react.useCallback(() => {
        setOpen(false);
        const target = returnFocusRef.current;
        returnFocusRef.current = null;
        if (target === null || target === undefined || target.isConnected !== true || typeof target.focus !== 'function') return;
        window.setTimeout(() => { target.focus(); }, 0);
      }, []);
      const changeTab = react.useCallback((next) => { setTab(next); }, []);
      react.useEffect(() => {
        const onOpen = (event) => {
          const trigger = event?.detail?.trigger;
          if (trigger !== null && trigger !== undefined && typeof trigger.focus === 'function') returnFocusRef.current = trigger;
          setOpen(true);
          const requested = event?.detail?.tab;
          if (requested === 'groups' || requested === 'mcp') setTab(requested);
        };
        window.addEventListener(OPEN_PANEL_EVENT, onOpen);
        return () => window.removeEventListener(OPEN_PANEL_EVENT, onOpen);
      }, []);
      return h(ManagerDialog, { t, open, tab, onTabChange: changeTab, onClose: close });
    }

    /** The centered manager window: group draft and MCP servers. */
    function ManagerDialog(props) {
      const { t, open, tab, onTabChange, onClose } = props;
      const [status, setStatus] = react.useState('loading');
      const [loadError, setLoadError] = react.useState(null);
      const [opError, setOpError] = react.useState(null);
      const [busy, setBusy] = react.useState(false);
      const [original, setOriginal] = react.useState([]);
      const [draft, setDraft] = react.useState([]);
      const [skills, setSkills] = react.useState([]);
      const [servers, setServers] = react.useState([]);
      const [selectedId, setSelectedId] = react.useState(null);
      const [query, setQuery] = react.useState('');
      const connectors = useConnectorPresence();

      const load = react.useCallback(async () => {
        try {
          const [stateValue, skillsValue, serversValue] = await Promise.all([
            rpc('manager.state.get', {}),
            rpc('manager.skills.list', {}),
            rpc('manager.mcp.list', {}),
          ]);
          const next = Array.isArray(stateValue?.groups) ? stateValue.groups : [];
          setOriginal(cloneGroups(next));
          setDraft(cloneGroups(next));
          setSkills(Array.isArray(skillsValue?.skills) ? skillsValue.skills : []);
          setServers(Array.isArray(serversValue?.servers) ? serversValue.servers : []);
          setLoadError(null);
          setStatus('ready');
        } catch (error) {
          setLoadError(errorMessage(error));
          setStatus('error');
        }
      }, []);

      const refreshServers = react.useCallback(async () => {
        const value = await rpc('manager.mcp.list', {});
        setServers(Array.isArray(value?.servers) ? value.servers : []);
      }, []);

      react.useEffect(() => {
        if (!open) return;
        setStatus('loading');
        setOpError(null);
        setQuery('');
        void load();
      }, [open, load]);

      react.useEffect(() => {
        if (status !== 'ready') return;
        if (selectedId !== null && draft.some((group) => group.id === selectedId)) return;
        setSelectedId(draft.length > 0 ? draft[0].id : null);
      }, [status, draft, selectedId]);

      const dirty = groupsDraftDirty(original, draft);
      const invalid = draft.some((group) => group.name.trim().length === 0);
      const selected = draft.find((group) => group.id === selectedId) ?? null;

      const patchGroup = (id, patch) => {
        setDraft((current) => current.map((group) => (group.id === id ? { ...group, ...patch } : group)));
      };
      const createGroup = () => {
        if (busy) return;
        newGroupSeq += 1;
        const id = `new:${newGroupSeq}`;
        setDraft((current) => [...current, { id, name: t('dialog.newGroup', { count: newGroupSeq }), enabled: true, skills: [] }]);
        setSelectedId(id);
        setQuery('');
      };
      const deleteGroup = (id) => {
        setDraft((current) => current.filter((group) => group.id !== id));
      };
      const addSkills = (names) => {
        if (selectedId === null) return;
        setDraft((current) => current.map((group) => (group.id === selectedId
          ? { ...group, skills: addSelectedToGroup(group.skills, new Set(names)) }
          : group)));
      };
      const removeSkills = (names) => {
        if (selectedId === null) return;
        setDraft((current) => current.map((group) => (group.id === selectedId
          ? { ...group, skills: removeSelectedFromGroup(group.skills, new Set(names)) }
          : group)));
      };

      const save = async () => {
        if (busy || !dirty || invalid) return;
        const operations = groupDraftOperations(original, draft);
        setBusy(true);
        setOpError(null);
        try {
          for (const id of operations.deletions) await rpc('manager.groups.delete', { id });
          for (const creation of operations.creations) {
            const created = await rpc('manager.groups.create', { name: creation.name });
            const id = created?.id;
            if (typeof id !== 'string') continue;
            if (!creation.enabled) await rpc('manager.groups.setEnabled', { id, enabled: false });
            if (creation.skills.length > 0) await rpc('manager.groups.addSkill', { id, skills: creation.skills });
          }
          for (const update of operations.updates) {
            if (update.name !== undefined) await rpc('manager.groups.rename', { id: update.id, name: update.name });
            if (update.enabled !== undefined) await rpc('manager.groups.setEnabled', { id: update.id, enabled: update.enabled });
            if (update.addSkills !== undefined) await rpc('manager.groups.addSkill', { id: update.id, skills: update.addSkills });
            if (update.removeSkills !== undefined) await rpc('manager.groups.removeSkill', { id: update.id, skills: update.removeSkills });
          }
          await load();
        } catch (error) {
          setOpError(errorMessage(error));
          await load();
        } finally {
          setBusy(false);
        }
      };
      const discard = () => {
        if (busy || !dirty) return;
        setOpError(null);
        setStatus('loading');
        void load();
      };

      const toggleServer = async (server, enabled) => {
        if (busy) return;
        setBusy(true);
        setOpError(null);
        try {
          await rpc('manager.mcp.toggle', { serverName: server.serverName, enabled });
          await refreshServers();
        } catch (error) {
          setOpError(errorMessage(error));
        } finally {
          setBusy(false);
        }
      };
      const removeServer = async (server) => {
        if (busy) return;
        setBusy(true);
        setOpError(null);
        try {
          await rpc('manager.mcp.remove', { serverName: server.serverName });
          await refreshServers();
        } catch (error) {
          setOpError(errorMessage(error));
        } finally {
          setBusy(false);
        }
      };
      const importServer = async (server) => {
        if (busy) return;
        setBusy(true);
        setOpError(null);
        try {
          await rpc('manager.mcp.importToConnector', { serverName: server.serverName });
          await refreshServers();
        } catch (error) {
          setOpError(errorMessage(error));
        } finally {
          setBusy(false);
        }
      };
      const addServer = async (input) => {
        if (busy) return false;
        setBusy(true);
        setOpError(null);
        try {
          await rpc('manager.mcp.add', input);
          await refreshServers();
          return true;
        } catch (error) {
          setOpError(errorMessage(error));
          return false;
        } finally {
          setBusy(false);
        }
      };
      const openConnectors = () => {
        if (openConnectorsTab()) { onClose(); return; }
        setOpError(t('dialog.connectorsUnavailable'));
      };

      const hint = opError !== null
        ? h('span', { className: 'msm-dialog-error', role: 'alert', title: opError }, opError)
        : invalid
          ? h('span', { className: 'msm-dialog-error' }, t('settings.nameRequired'))
          : dirty
            ? h('span', { className: 'msm-dialog-hint' }, t('dialog.dirty'))
            : null;

      return h(Modal, { open, onClose, title: t('panel.title'), headless: true, className: 'msm-dialog' },
        h('header', { className: 'msm-dialog-head' },
          h('h2', { className: 'msm-dialog-title' }, t('panel.title')),
          h('button', {
            type: 'button',
            className: 'msm-dialog-close',
            'aria-label': t('panel.close'),
            title: t('panel.close'),
            onClick: onClose,
          }, h(IconCloseOutlineRegular, { size: 14 })),
        ),
        h('div', { className: 'msm-dialog-toolbar' },
          h(SegmentedTabs, {
            size: 'sm',
            className: 'msm-dialog-tabs',
            label: t('dialog.tabsLabel'),
            value: tab,
            onChange: (next) => { setQuery(''); onTabChange(next); },
            items: [
              { value: 'groups', label: t('tab.groups'), id: `${DIALOG_ID}-groups`, panelId: `${DIALOG_ID}-groups-panel` },
              { value: 'mcp', label: t('tab.mcp'), id: `${DIALOG_ID}-mcp`, panelId: `${DIALOG_ID}-mcp-panel` },
            ],
          }),
          h(Input, {
            className: 'msm-dialog-search',
            icon: h(IconSearchOutlineRegular, { size: 14 }),
            value: query,
            placeholder: tab === 'groups' ? t('dialog.searchGroups') : t('dialog.searchServers'),
            'aria-label': tab === 'groups' ? t('dialog.searchGroups') : t('dialog.searchServers'),
            'data-modal-autofocus': true,
            onChange: (event) => setQuery(event.target.value),
          }),
          tab === 'groups'
            ? h(Button, {
                variant: 'primary',
                size: 'sm',
                icon: h(IconPlusOutlineRegular, { size: 13 }),
                disabled: busy || status !== 'ready',
                onClick: createGroup,
              }, t('group.create'))
            : null,
        ),
        status === 'loading'
          ? h('div', { className: 'msm-dialog-status', role: 'status' }, t('state.loading'))
          : status === 'error'
            ? h('div', { className: 'msm-dialog-status' },
                h('p', { className: 'msm-dialog-error' }, loadError),
                h(Button, { variant: 'primary', size: 'sm', onClick: () => { setStatus('loading'); void load(); } },
                  t('state.retry')),
              )
            : h('div', {
                className: 'msm-dialog-panel',
                role: 'tabpanel',
                id: `${DIALOG_ID}-${tab}-panel`,
                'aria-labelledby': `${DIALOG_ID}-${tab}`,
                'aria-busy': busy ? 'true' : undefined,
              },
                tab === 'groups'
                  ? h(react.Fragment, null,
                      h(GroupRail, {
                        t,
                        groups: draft,
                        selectedId,
                        busy,
                        query,
                        onSelect: setSelectedId,
                        onToggle: (id, enabled) => patchGroup(id, { enabled }),
                        onDelete: deleteGroup,
                      }),
                      selected === null
                        ? h('div', { className: 'msm-dialog-empty' }, t(draft.length === 0 ? 'dialog.emptyDetailNoGroups' : 'dialog.emptyDetail'))
                        : h(GroupEditor, {
                            key: selected.id,
                            t,
                            group: selected,
                            skills,
                            busy,
                            onRename: (name) => patchGroup(selected.id, { name }),
                            onSetEnabled: (enabled) => patchGroup(selected.id, { enabled }),
                            onAddSkills: addSkills,
                            onRemoveSkills: removeSkills,
                          }),
                    )
                  : h(McpPane, { t, servers, busy, query, connectors, onImport: importServer, onToggle: toggleServer, onRemove: removeServer, onAdd: addServer }),
              ),
        h('div', { className: 'msm-dialog-foot' },
          connectors
            ? h(Button, { variant: 'ghost', size: 'sm', onClick: openConnectors }, t('settings.openConnectors'))
            : null,
          h('div', { className: 'msm-dialog-foot-hint' }, hint),
          h('div', { className: 'msm-dialog-foot-actions' },
            h(Button, { variant: 'ghost', size: 'sm', disabled: busy || !dirty, onClick: discard }, t('settings.discard')),
            h(Button, { variant: 'primary', size: 'sm', disabled: busy || !dirty || invalid, onClick: () => { void save(); } },
              busy ? t('session.saving') : t('settings.save')),
          ),
        ),
      );
    }

    // ── plugin page navigation ─────────────────────────────────────────────
    /** The Plugins page store exposed by its main-slot registration. */
    function pluginsPageStore(ctx) {
      const entries = ctx?.slots?.entries?.('main');
      const entry = Array.isArray(entries) ? entries.find((item) => item?.options?.key === 'plugins') : undefined;
      const store = entry?.store;
      if (store === null || store === undefined || typeof store.create !== 'function') return null;
      try {
        const instance = store.create();
        return typeof instance?.actions?.setTab === 'function' ? instance : null;
      } catch {
        return null;
      }
    }

    /** The Connectors tab's localized label from its plugins.tab registration. */
    function connectorsTabLabel(ctx) {
      const entries = ctx?.slots?.entries?.('plugins.tab');
      const entry = Array.isArray(entries) ? entries.find((item) => item?.options?.id === CONNECTORS_TAB_ID) : undefined;
      const label = entry?.options?.label;
      if (typeof label === 'function') {
        try { return label(); } catch { return undefined; }
      }
      return typeof label === 'string' ? label : undefined;
    }

    /** Click the labeled Plugins tab after the page renders it. */
    function clickPluginsTab(label, attempts) {
      if (typeof document === 'undefined' || typeof window === 'undefined') return false;
      const find = () => {
        const tabs = document.querySelectorAll('[data-plugin-header-part="tabs"] [role="tab"]');
        for (const tab of tabs) if (tab.textContent?.trim() === label) return tab;
        return null;
      };
      const target = find();
      if (target !== null) { target.click(); return true; }
      if (attempts <= 0) return false;
      window.requestAnimationFrame(() => { clickPluginsTab(label, attempts - 1); });
      return true;
    }

    /** Open the Plugins page's official Connectors tab. */
    function openConnectorsTab(context) {
      const ctx = context === undefined ? clientCtx : context;
      const navigation = ctx?.get('pluginNavigation');
      if (navigation === null || navigation === undefined) return false;
      const page = pluginsPageStore(ctx);
      const label = connectorsTabLabel(ctx);
      const plan = connectorsNavigationPlan({
        hasOpenTab: typeof navigation.openTab === 'function',
        hasOpenList: typeof navigation.openList === 'function',
        hasPageStore: page !== null,
        hasTabLabel: typeof label === 'string' && label.length > 0,
      });
      if (plan === 'open-tab') { navigation.openTab(CONNECTORS_TAB_ID); return true; }
      if (plan === 'page-store') {
        navigation.openList();
        page.actions.setTab(CONNECTORS_TAB_ID);
        const snapshot = typeof page.getSnapshot === 'function' ? page.getSnapshot() : null;
        return snapshot === null || snapshot === undefined ? true : snapshot.tab === CONNECTORS_TAB_ID;
      }
      if (plan === 'dom-tab') { navigation.openList(); return clickPluginsTab(label, 8); }
      return false;
    }

    /** Open the Plugins page list when plugin navigation exists. */
    function openPluginsPage() {
      const navigation = clientCtx?.get('pluginNavigation');
      if (navigation !== null && navigation !== undefined && typeof navigation.openList === 'function') {
        navigation.openList();
        return true;
      }
      return false;
    }

    // ── shared session-group selection ─────────────────────────────────────
    /** Load and write one session's group override; shared by both menu entries. */
    function useSessionGroupSelection(sessionId) {
      const [groups, setGroups] = react.useState([]);
      const [override, setOverride] = react.useState(null);
      const [status, setStatus] = react.useState('loading');
      const [busy, setBusy] = react.useState(false);
      const [unavailable, setUnavailable] = react.useState(false);
      const pendingRef = react.useRef(clearPendingSelection());

      const load = react.useCallback(async () => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          setStatus('ready');
          return;
        }
        setStatus('loading');
        try {
          const stateValue = await rpc('manager.state.get', {});
          const nextGroups = Array.isArray(stateValue?.groups) ? stateValue.groups : [];
          setGroups(nextGroups);
          try {
            const sessionValue = await rpc('manager.session.get', { sessionId });
            setOverride(sessionValue?.override == null
              ? null
              : normalizeOverride(sessionValue.override.enabledGroupIds, nextGroups));
            setUnavailable(false);
          } catch (error) {
            if (isSessionUnavailable(error, sessionId)) {
              setUnavailable(true);
              setOverride(null);
            }
          }
          setStatus('ready');
        } catch {
          setStatus('ready');
        }
      }, [sessionId]);

      const write = react.useCallback(async (selection, retry = false) => {
        if (busy) return;
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          pendingRef.current = stagePendingSelection(pendingRef.current, null, selection);
          return;
        }
        setBusy(true);
        try {
          await rpc('manager.session.set', { sessionId, enabledGroupIds: selection });
          setOverride(selection);
          pendingRef.current = clearPendingSelection();
          setUnavailable(false);
        } catch (error) {
          if (isSessionUnavailable(error, sessionId)) {
            if (!retry) pendingRef.current = stagePendingSelection(pendingRef.current, sessionId, selection);
            setUnavailable(true);
          }
        } finally {
          setBusy(false);
        }
      }, [busy, sessionId]);

      react.useEffect(() => { void load(); }, [load]);
      react.useEffect(() => {
        if (busy) return;
        if (!pendingSelectionReady(pendingRef.current, sessionId)) return;
        pendingRef.current = markPendingRetried(pendingRef.current);
        void write(pendingRef.current.selection, true);
      }, [busy, sessionId, write]);

      const setFollow = (checked) => {
        if (checked) {
          void write(null);
          return;
        }
        const view = sessionSelectionView(override, groups);
        void write(sessionOverridePayload(false, view.selected));
      };
      const toggleGroup = (groupId) => {
        const view = sessionSelectionView(override, groups);
        void write(sessionOverridePayload(false, toggleGroupId(view.selected, groupId)));
      };

      return { groups, override, status, busy, unavailable, setFollow, toggleGroup, refresh: load };
    }

    /** One native checkbox row; Enter mirrors the checkbox's Space toggle. */
    function SessionCheckboxRow({ checked, label, disabled, busy, onChange, onEnter, onFocus }) {
      return h('div', {
        className: 'msm-session-dialog-row',
        onClickCapture: (event) => {
          if (!busy) return;
          event.preventDefault();
          event.stopPropagation();
        },
        onFocusCapture: (event) => { if (typeof onFocus === 'function') onFocus(event.target); },
        onKeyDown: (event) => {
          if (busy && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            return;
          }
          if (event.key !== 'Enter') return;
          event.preventDefault();
          if (!disabled) onEnter();
        },
      }, h(Checkbox, {
        className: 'msm-session-dialog-check',
        checked,
        label,
        disabled,
        onChange,
      }));
    }

    /** Checkbox rows shared by both session-popover entries. */
    function SessionGroupRows({ t, controller, onRowFocus }) {
      const view = sessionSelectionView(controller.override, controller.groups);
      const disabled = controller.unavailable || controller.status !== 'ready';
      return h(react.Fragment, null,
        h(SessionCheckboxRow, {
          checked: view.followGlobal,
          label: t('session.follow'),
          disabled,
          busy: controller.busy,
          onFocus: onRowFocus,
          onChange: (checked) => { if (!controller.busy) controller.setFollow(checked); },
          onEnter: () => { if (!controller.busy) controller.setFollow(!view.followGlobal); },
        }),
        controller.groups.length === 0
          ? h('p', { className: 'msm-session-dialog-note' }, t('session.empty'))
          : controller.groups.map((group) => h(SessionCheckboxRow, {
              key: group.id,
              checked: view.selected.includes(group.id),
              label: group.name,
              disabled,
              busy: controller.busy,
              onFocus: onRowFocus,
              onChange: () => { if (!controller.busy) controller.toggleGroup(group.id); },
              onEnter: () => { if (!controller.busy) controller.toggleGroup(group.id); },
            })),
        controller.unavailable
          ? h('p', { className: 'msm-session-dialog-note' }, t('session.unavailable'))
          : null,
      );
    }

    /** A non-modal dialog anchored under a header or new-session trigger. */
    function SessionGroupPopover(props) {
      const t = props.t;
      const sessionId = props.sessionId;
      const controller = useSessionGroupSelection(sessionId);
      const [open, setOpen] = react.useState(false);
      const [clamp, setClamp] = react.useState(null);
      const triggerRef = react.useRef(null);
      const panelRef = react.useRef(null);
      const clampRef = react.useRef(null);
      const lastRowRef = react.useRef(null);
      const wasBusyRef = react.useRef(false);
      const idsRef = react.useRef(null);
      if (idsRef.current === null) {
        sessionPopoverSeq += 1;
        idsRef.current = {
          dialog: `msm-session-dialog-${sessionPopoverSeq}`,
          title: `msm-session-title-${sessionPopoverSeq}`,
          anchor: `--msm-session-anchor-${sessionPopoverSeq}`,
        };
      }
      const ids = idsRef.current;
      const Portal = typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal() : null;
      const dismiss = react.useCallback(() => { setOpen(false); }, []);
      const close = react.useCallback(() => {
        dismiss();
        if (typeof window !== 'undefined') {
          window.setTimeout(() => { returnFocusTo(triggerRef.current); }, 0);
        } else {
          returnFocusTo(triggerRef.current);
        }
      }, [dismiss]);
      const measure = react.useCallback(() => {
        if (!open || typeof window === 'undefined') return;
        const panel = panelRef.current;
        const trigger = triggerRef.current;
        if (panel === null || trigger === null) return;
        const viewportWidth = Math.max(0, window.innerWidth);
        const viewportHeight = Math.max(0, window.innerHeight);
        const panelRect = panel.getBoundingClientRect();
        const triggerRect = trigger.getBoundingClientRect();
        const width = Math.min(320, Math.max(0, viewportWidth - 16));
        const margin = 8;
        const fits = panelRect.left >= margin && panelRect.right <= viewportWidth - margin
          && panelRect.top >= margin && panelRect.bottom <= viewportHeight - margin
          && panelRect.width <= width;
        if (fits && clampRef.current === null) return;
        const next = clampPopoverLayout({
          viewportWidth,
          viewportHeight,
          panelHeight: panelRect.height,
          triggerLeft: triggerRect.left,
          triggerTop: triggerRect.top,
          triggerBottom: triggerRect.bottom,
        });
        clampRef.current = next;
        setClamp(next);
      }, [open]);
      useDismissOnOutsidePointer(triggerRef, open, close, panelRef);
      react.useEffect(() => {
        if (!open) return;
        const onKeyDown = (event) => { handlePopoverKeydown(event, close); };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
      }, [open, close]);
      react.useEffect(() => {
        if (!open) return;
        const onResize = () => { measure(); };
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
      }, [open, measure]);
      react.useEffect(() => {
        if (!open) {
          clampRef.current = null;
          setClamp(null);
        }
      }, [open]);
      react.useEffect(() => {
        if (wasBusyRef.current && !controller.busy) {
          const panel = panelRef.current;
          const active = typeof document === 'undefined' ? null : document.activeElement;
          const target = lastRowRef.current;
          if (shouldRestoreRowFocus(panel, active, target)) target.focus();
        }
        wasBusyRef.current = controller.busy;
      }, [controller.busy]);
      react.useLayoutEffect(() => {
        if (!open) return;
        measure();
        focusFirstInPanel(panelRef.current);
      }, [open, controller.status, measure]);
      if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
      const actions = Array.isArray(props.actions) ? props.actions : [];
      const toggle = () => {
        if (open) { close(); return; }
        void controller.refresh();
        setOpen(true);
      };
      const onPanelBlur = (event) => {
        if (shouldCloseOnFocusLeave(panelRef.current, triggerRef.current, event.relatedTarget)) close();
      };
      return h(react.Fragment, null,
        h(Button, {
          ref: triggerRef,
          variant: 'ghost',
          size: 'sm',
          icon: props.icon ?? h(IconSettingsOutlineRegular, { size: 14 }),
          className: props.triggerClass,
          style: { anchorName: ids.anchor },
          'aria-label': props.title,
          title: props.title,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-controls': open ? ids.dialog : undefined,
          onClick: toggle,
        },
          h('span', { className: 'msm-toggle-label' }, props.label),
          h(IconChevronDownOutlineRegular, { size: 12 }),
        ),
        open && Portal !== null
          ? h(Portal, null,
              h('div', {
                ref: panelRef,
                id: ids.dialog,
                role: 'dialog',
                'aria-labelledby': ids.title,
                'aria-busy': controller.busy ? 'true' : undefined,
                tabIndex: -1,
                className: 'msm-session-dialog',
                style: { positionAnchor: ids.anchor, ...(clamp ?? {}) },
                onBlur: onPanelBlur,
              },
                h('h2', { id: ids.title, className: 'msm-session-dialog-title' }, t('menu.sessionGroups')),
                h('div', { className: 'msm-session-dialog-rows' },
                  controller.status === 'loading'
                    ? h('p', { className: 'msm-session-dialog-note', role: 'status' }, t('state.loading'))
                    : h(SessionGroupRows, {
                        t,
                        controller,
                        onRowFocus: (target) => { lastRowRef.current = target; },
                      }),
                ),
                actions.length > 0 && controller.status === 'ready'
                  ? h('div', { className: 'msm-session-dialog-actions' },
                      h('div', { className: 'msm-session-dialog-divider' }),
                      actions.map((action) => h(Button, {
                        key: action.id,
                        variant: 'ghost',
                        size: 'sm',
                        onClick: () => { runPopoverAction(dismiss, action.onSelect, triggerRef.current); },
                      }, action.label)),
                    )
                  : null,
              ),
            )
          : null,
      );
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
      const [confirmingServer, setConfirmingServer] = react.useState(null);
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

      /** Close the settings modal before leaving for Connectors or Plugins. */
      const navigateFromSettings = (target) => {
        closeThenNavigate(props.close, () => {
          if (target === 'connectors') {
            if (!openConnectorsTab()) openPluginsPage();
          } else {
            openPluginsPage();
          }
        });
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
                h('div', { className: 'msm-settings-members-head' }, t('settings.members')),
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
              server.source !== 'user'
                ? null
                : confirmingServer === server.serverName
                  ? h('div', { className: 'msm-settings-confirm' },
                      h('span', { className: 'msm-settings-confirm-text' }, t('dialog.deleteServerConfirm', { name: server.serverName })),
                      h(Button, { variant: 'primary', size: 'sm', disabled: busy,
                        onClick: () => { setConfirmingServer(null); void removeServer(server); } }, t('dialog.confirmDelete')),
                      h(Button, { variant: 'ghost', size: 'sm', disabled: busy, onClick: () => setConfirmingServer(null) },
                        t('dialog.cancel')),
                    )
                  : h(Button, { variant: 'ghost', size: 'sm', disabled: busy,
                      onClick: () => setConfirmingServer(server.serverName) },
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
          onClick: () => navigateFromSettings(connectors ? 'connectors' : 'plugins') },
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
              h(Button, { variant: 'ghost', size: 'sm', onClick: () => navigateFromSettings('connectors') },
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

    // ── header popover (conversation.session.header.actions entry) ──────────
    function PanelToggleButton(props) {
      const t = makeT(props.t);
      const sessionId = props.sessionId;
      const connectors = useConnectorPresence();
      if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
      const actions = sessionPopoverActions(t, connectors);
      return h(SessionGroupPopover, {
        t,
        sessionId,
        icon: h(GearIcon, { size: 14 }),
        label: t('header.label'),
        title: t('header.title'),
        triggerClass: 'msm-header-trigger',
        useDocumentPortal: props.useDocumentPortal,
        actions,
      });
    }

    // ── new-session group entry (conversation.hero.options) ────────────────
    function HeroSessionGroupsButton(props) {
      const t = makeT(props.t);
      const sessionId = props.sessionId;
      if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
      return h(SessionGroupPopover, {
        t,
        sessionId,
        icon: h(GearIcon, { size: 14 }),
        label: t('hero.groups'),
        title: t('hero.title'),
        triggerClass: 'msm-hero-trigger',
        useDocumentPortal: props.useDocumentPortal,
        actions: sessionPopoverActions(t, false),
      });
    }

    const PANEL_CSS = [
      // manager dialog
      '.msm-dialog[role=dialog]{box-sizing:border-box;width:min(960px,calc(100vw - 48px));height:min(720px,calc(100vh - 48px));max-width:100%;max-height:100%;padding:0;gap:0;overflow:hidden}',
      '.msm-dialog-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:none;padding:20px 24px 12px}',
      '.msm-dialog-title{margin:0;color:var(--dsw-alias-label-primary);font-size:16px;line-height:24px;font-weight:500}',
      '.msm-dialog-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '@media (hover:hover){.msm-dialog-close:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      '.msm-dialog-close:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.msm-dialog-toolbar{display:flex;align-items:center;gap:12px;flex:none;padding:0 24px 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.msm-dialog-tabs{flex:none}',
      '.msm-dialog-search{flex:1;min-width:0;max-width:320px;margin-left:auto}',
      '.msm-dialog-panel{flex:1;min-height:0;display:grid;grid-template-columns:264px minmax(0,1fr);overflow:hidden}',
      '@media (max-width:720px){.msm-dialog-panel{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,220px) minmax(0,1fr)}.msm-dialog-rail{max-height:220px;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l1)}.msm-dialog-head,.msm-dialog-toolbar,.msm-dialog-foot{padding-left:16px;padding-right:16px}.msm-dialog-toolbar{flex-wrap:wrap}}',
      '.msm-dialog-status{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);text-align:center}',
      '.msm-dialog-rail{display:flex;flex-direction:column;gap:2px;min-height:0;overflow-y:auto;padding:12px;border-right:1px solid var(--dsw-alias-border-l1);scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}',
      '.msm-dialog-empty{display:flex;align-items:center;justify-content:center;padding:24px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);text-align:center}',
      '.msm-dialog-detail{display:flex;flex-direction:column;gap:18px;min-width:0;min-height:0;overflow-y:auto;padding:16px 24px 20px;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}',
      '.msm-dialog-mcp{display:flex;flex-direction:column;gap:18px;grid-column:1/-1;min-width:0;min-height:0;overflow-y:auto;padding:16px 24px 20px;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}',
      '.msm-dialog-foot{display:flex;align-items:center;gap:12px;flex:none;padding:12px 24px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.msm-dialog-foot-hint{display:flex;align-items:center;justify-content:center;flex:1;min-width:0;overflow:hidden}',
      '.msm-dialog-foot-actions{display:flex;align-items:center;gap:8px;flex:none}',
      '.msm-dialog-hint{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxs-12)}',
      '.msm-dialog-error{min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-state-error-primary);font:var(--dsw-font-xxs-12)}',
      '.msm-dialog-error[role=alert]{white-space:normal;overflow-wrap:anywhere}',
      // group rail
      '.msm-rail-row{display:flex;align-items:center;gap:6px;min-width:0;padding:3px 4px 3px 8px;border-radius:var(--dsw-radius-sm)}',
      '.msm-rail-row[data-selected]{background:var(--dsw-specific-sidebar-nav-item-active)}',
      '@media (hover:hover){.msm-rail-row:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      '.msm-rail-check{flex:none;gap:0}',
      '.msm-rail-check>span:last-child{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}',
      '.msm-rail-main{display:flex;flex-direction:column;justify-content:center;gap:0;flex:1;min-width:0;min-height:30px;padding:1px 2px;border:0;border-radius:var(--dsw-radius-xs);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
      '.msm-rail-main:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      '.msm-rail-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-strong-12);font-weight:500}',
      '.msm-rail-count{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxxs-11)}',
      '.msm-rail-actions{display:inline-flex;align-items:center;gap:2px;flex:none;opacity:0;transition:opacity .12s ease}',
      '.msm-rail-row:hover .msm-rail-actions,.msm-rail-row:focus-within .msm-rail-actions{opacity:1}',
      '@media (hover:none){.msm-rail-actions{opacity:1}}',
      '.msm-rail-actions .msm-rail-action{width:24px;height:24px;min-height:24px;padding:0;color:var(--dsw-alias-label-tertiary)}',
      '@media (hover:hover){.msm-rail-actions .msm-rail-action:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}}',
      '.msm-rail-actions .msm-rail-action:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px}',
      '@media (hover:hover){.msm-rail-actions .msm-rail-danger:hover:not(:disabled){color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-interactive-bg-hover-danger)}}',
      '.msm-rail-confirm{display:flex;flex-direction:column;gap:4px;flex:1;min-width:0}',
      '.msm-rail-confirm-text{color:var(--dsw-alias-state-error-primary);font:var(--dsw-font-xxs-12)}',
      '.msm-rail-confirm-actions{display:flex;gap:4px}',
      '.msm-rail-confirm-actions .msm-rail-confirm-button{flex:1;padding:0 6px}',
      '.msm-rail-empty{margin:0;padding:16px 8px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);line-height:18px;text-align:center}',
      // detail pane
      '.msm-detail-head{display:flex;align-items:center;gap:12px}',
      '.msm-detail-name{flex:1;min-width:0}',
      '.msm-section{display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.msm-section-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
      '.msm-section-title{margin:0;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxxs-strong-11);font-weight:500;letter-spacing:.02em}',
      '.msm-section-count{color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxxs-11);font-variant-numeric:tabular-nums}',
      '.msm-section-actions{display:inline-flex;align-items:center;gap:4px;margin-left:auto;flex-wrap:wrap}',
      '.msm-section-search{width:100%}',
      '.msm-section-empty{margin:0;padding:10px 8px;border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);line-height:18px;text-align:center}',
      '.msm-section-error{margin:0;color:var(--dsw-alias-state-error-primary);font:var(--dsw-font-xxs-12);line-height:18px}',
      '.msm-check-list{display:flex;flex-direction:column;gap:1px;max-height:220px;overflow-y:auto;padding:2px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}',
      '.msm-check-row{min-width:0;padding:6px 8px;border-radius:var(--dsw-radius-xs)}',
      '@media (hover:hover){.msm-check-row:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      // mcp tab
      '.msm-server-list{display:flex;flex-direction:column;gap:6px}',
      '.msm-server-row{display:flex;align-items:center;gap:10px;min-width:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1)}',
      '.msm-server-main{display:flex;flex-direction:column;gap:1px;flex:1;min-width:0}',
      '.msm-server-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-strong-12);font-weight:500}',
      '.msm-server-meta{color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxxs-11);font-variant-numeric:tabular-nums}',
      '.msm-inline-confirm{display:flex;align-items:center;gap:6px;flex:1;min-width:0;flex-wrap:wrap}',
      '.msm-inline-confirm-text{flex:1 1 140px;min-width:140px;color:var(--dsw-alias-state-error-primary);font:var(--dsw-font-xxs-12);overflow-wrap:anywhere}',
      '.msm-form-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}',
      '.msm-form-name{box-sizing:border-box;flex:1;min-width:200px}',
      '.msm-form-field{box-sizing:border-box;width:100%;max-width:100%;min-width:0}',
      '.msm-form-fields{display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.msm-form-submit{align-self:flex-start}',
      // session popover (unchanged)
      '.msm-toggle-label{font:var(--dsw-font-xxs-strong-12);font-weight:500;white-space:nowrap}',
      '.msm-header-trigger{gap:6px}',
      '.msm-hero-trigger{gap:6px}',
      '.msm-session-dialog{position:fixed;top:anchor(bottom);left:anchor(left);margin-top:6px;z-index:1300;box-sizing:border-box;width:min(320px,calc(100vw - 16px));max-width:calc(100vw - 16px);max-height:min(70vh,520px);overflow-x:hidden;overflow-y:auto;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-panel);font:var(--dsw-font-xs-13);scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent;position-try-fallbacks:flip-inline,flip-block}',
      '.msm-session-dialog-title{margin:0 0 8px;font:var(--dsw-font-s-14);font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.msm-session-dialog-rows{display:flex;flex-direction:column;gap:2px;min-width:0;max-width:100%;overflow-x:hidden}',
      '.msm-session-dialog-row{display:flex;align-items:center;min-width:0;max-width:100%}',
      '.msm-session-dialog-check{display:flex;align-items:center;gap:8px;min-width:0;max-width:100%;box-sizing:border-box;padding:6px 8px;border-radius:var(--dsw-radius-xs);font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-primary)}',
      '.msm-session-dialog-check>span:last-child{min-width:0;max-width:100%;white-space:normal;overflow-wrap:anywhere;word-break:break-word}',
      '.msm-session-dialog-check:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.msm-session-dialog-note{margin:4px 8px 0;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);line-height:18px;overflow-wrap:anywhere}',
      '.msm-session-dialog-divider{flex:0 0 100%;height:1px;margin:10px 0 8px;background:var(--dsw-alias-border-l1)}',
      '.msm-session-dialog-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px}',
      '@media (max-width:480px){.msm-hero-trigger{max-width:100%}.msm-hero-trigger .msm-toggle-label{display:none}}',
      // settings section (unchanged)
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
      '.msm-settings-members-head{flex-basis:100%;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxxs-strong-11);font-weight:500;letter-spacing:.02em}',
      '.msm-settings-check{min-width:0}',
      '.msm-settings-footer{display:flex;justify-content:flex-end;gap:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}',
      '.msm-settings-banner{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12)}',
      '.msm-settings-empty,.msm-settings-note{margin:0;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);line-height:18px}',
      '.msm-settings-error{margin:0;color:var(--dsw-alias-state-error-primary);font:var(--dsw-font-xxs-12);line-height:18px}',
      '.msm-settings-server{display:flex;align-items:center;gap:10px;min-width:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1)}',
      '.msm-settings-server-main{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}',
      '.msm-settings-server-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxs-strong-12);font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.msm-settings-server-meta{color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxxs-11)}',
      '.msm-settings-confirm{display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0;flex-wrap:wrap}',
      '.msm-settings-confirm-text{color:var(--dsw-alias-state-error-primary);font:var(--dsw-font-xxs-12);overflow-wrap:anywhere}',
      '.msm-settings-form{display:flex;flex-wrap:wrap;gap:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}',
      '.msm-settings-form .msm-settings-input{flex:1;min-width:140px}',
      '@media (max-width:720px){.msm-dialog-panel{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,220px) minmax(0,1fr)}.msm-dialog-rail{max-height:220px;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l1)}.msm-dialog-head,.msm-dialog-toolbar,.msm-dialog-foot{padding-left:16px;padding-right:16px}.msm-dialog-toolbar{flex-wrap:wrap}.msm-dialog-mcp{grid-row:1/-1;padding-left:16px;padding-right:16px}.msm-dialog-mcp .msm-form-name{flex:1 1 100%;width:100%;min-width:0}.msm-dialog-mcp .msm-form-row{gap:8px}}',
      '@media (prefers-reduced-motion:reduce){.msm-rail-actions{transition:none}}',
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
      }, ManagerDialogHost));
      ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
        name: 'conversation.session.header.actions',
        id: 'mcp-skill-manager-toggle',
        order: 10,
        label: () => slotT('header.label'),
        locale: 'mcp-skill-manager',
      }, PanelToggleButton));
      ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
        name: 'conversation.hero.options',
        id: 'mcp-skill-manager-hero-groups',
        order: 10,
        label: () => slotT('hero.title'),
        locale: 'mcp-skill-manager',
      }, HeroSessionGroupsButton));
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
      filterSkillRows,
      filterGroupRows,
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
      sessionSelectionView,
      sessionOverridePayload,
      clearPendingSelection,
      stagePendingSelection,
      pendingSelectionReady,
      markPendingRetried,
      closeThenNavigate,
      focusFirstInPanel,
      returnFocusTo,
      handlePopoverKeydown,
      clampPopoverLayout,
      shouldCloseOnFocusLeave,
      shouldRestoreRowFocus,
      hasConnectorTab,
      popoverActionIds,
      sessionPopoverActions,
      settingsSegmentIds,
      isImportableMcp,
      countKey,
      groupsDraftDirty,
      groupDraftOperations,
      connectorsNavigationPlan,
      openConnectorsTab,
      runPopoverAction,
    };
    return module.exports;
  },
});
