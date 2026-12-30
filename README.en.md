<div align="center">

# 🗂️ DeepSeek Harness Skills & MCPs Group Manager

**A DSH plugin that groups Skills, filters the model skill catalog, toggles MCP servers independently, and manages everything from native popovers and a settings page**

[![npm version](https://img.shields.io/npm/v/dsh-skills-mcp-group-manager?style=flat-square&logo=npm)](https://www.npmjs.com/package/dsh-skills-mcp-group-manager)
[![npm downloads](https://img.shields.io/npm/dm/dsh-skills-mcp-group-manager?style=flat-square&logo=npm)](https://www.npmjs.com/package/dsh-skills-mcp-group-manager)
[![license](https://img.shields.io/npm/l/dsh-skills-mcp-group-manager?style=flat-square)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D18-brightgreen?style=flat-square&logo=node.js)](package.json)
[![GitHub release](https://img.shields.io/github/v/release/SeverusZh/dsh-skills-mcp-group-manager?style=flat-square&logo=github)](https://github.com/SeverusZh/dsh-skills-mcp-group-manager/releases)
[![GitHub stars](https://img.shields.io/github/stars/SeverusZh/dsh-skills-mcp-group-manager?style=flat-square&logo=github)](https://github.com/SeverusZh/dsh-skills-mcp-group-manager)
[![DSH](https://img.shields.io/badge/DSH-0.1.7--rc.1%20%2F%200.2.1--rc.1-blue?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

</div>

---

## ✨ 功能特性 / Features

- **🎯 Skill Groups** — create / rename / delete groups, groups are collapsible; both the member and picker views are list + multi-select, supporting select-all / deselect-all after search filtering and batch add / remove.
- **🧠 Injection Filtering** — the context injects only the Skills that appear in enabled groups (union, deduplicated, one at a time); ungrouped Skills are not injected by default; switching groups refreshes the catalog live.
- **🔌 MCP Management** — enumerate all MCP servers (profile config + user-added) and toggle them independently; user-added MCPs are mounted dynamically and persisted, restored automatically on restart. When the official Connectors plugin is present, the manager dialog can import user-added servers into the official connector configuration.
- **💾 Persistence** — `~/.dsh/mcp-skill-manager/state.json` (atomic write); the next session reuses the previous group settings by default.
- **🖥️ UI** — the header button opens an anchored popover with this session's group checkboxes, follow-global, global group management, and the Connectors entry; it is a non-modal `role="dialog"` that closes on Escape or an outside click and returns focus to the trigger. The new-session "Skills" entry reuses the same content under the "Session skills groups" title; its footer is closed by a 1px divider and carries a "Global group management" action at the bottom right. Selecting it closes the popover before `OPEN_PANEL_EVENT` opens the manager, and the close path does not return focus to the discarded trigger. Global management is a centered wide dialog (about 960×720, list on the left, details on the right, save / discard in the footer): opening loads the snapshot, edits stay local, save writes the diff through the existing RPC methods, discard reloads, and deletion asks inline. The `settings.section` (`skills-mcp`) keeps groups / MCP / connectors segments. The Connectors entry opens the Plugins page's Connectors tab directly.

## 🖼️ 界面预览 / Screenshots

The manager is a centered modal: title row, Groups / MCP toolbar, a group list beside the detail pane, and a save / discard footer; the session popover stays anchored and non-modal. Preview screenshots will be recaptured with the new layout.

## 📦 安装 / Install

```bash
# 单命令安装(无需其他步骤)
dsh plugin --profile web add dsh-skills-mcp-group-manager

# 重启 web profile 进程后生效(当前 GUI 由 dsh web 提供,重启后刷新页面)
```

> **Why no extra steps?** The host half-plugin has zero external package dependencies (only Node built-ins and local modules), so the `link:` install performed by `dsh plugin add` resolves directly — no symlinks or build step needed.

## 🗑️ 卸载 / Uninstall

```bash
dsh plugin --profile web remove dsh-skills-mcp-group-manager
```

The plugin state lives in `mcp-skill-manager/` under the actual `DSH_HOME` (or `~/.dsh/mcp-skill-manager/` when `DSH_HOME` is unset). When the package manager runs the package's `postuninstall` script (`scripts/cleanup.mjs`), it removes that directory for the actual `DSH_HOME`. Package managers such as pnpm 11 in their default dependency-script policy do not run a dependency's uninstall scripts on `dsh plugin remove`; the plugin itself is removed but the state directory remains. Check the actual `DSH_HOME` and remove only its `mcp-skill-manager/` directory manually, or run `node <plugin-install-dir>/scripts/cleanup.mjs`.

## 🧱 组成 / Structure

| File | Description |
| --- | --- |
| `lib/index.js` | Host half-plugin: state model, skill catalog filtering (shadow provider `skill-manager-filter`), MCP enumeration / restrict / dynamic mount (via the loader), 15 `manager_*` tools, RPC route `/plugins/dsh-skills-mcp-group-manager/rpc` |
| `lib/client.js` | Client half-plugin: centered manager dialog + native header popover + new-session preselection + settings page |
| `lib/state.js` | Pure state logic (zero dependencies) |
| `lib/store.js` | State storage (atomic write + cross-generation serialized commit + fault-tolerant read) |
| `lib/state-coordinator.js` | Per-process, per-profile state generation and commit coordination (visible write failures, stale writes rejected) |
| `lib/mcp-lifecycle.js` | Dynamic MCP entry ownership, cross-module unique ids, readiness checks, and shared teardown |
| `scripts/cleanup.mjs` | `postuninstall` cleanup script |
| `cordis.patch.yml` | Bundle patch that inserts the plugin line into the host composition |

## 🛠️ 工具 / Tools

`manager_groups_list/create/delete/rename/set_enabled/add_skill/remove_skill`, `manager_skills_list`, `manager_session_get/set`, `manager_mcp_list/toggle/add/remove/import_to_connector`.

## 🔌 Import to Connectors

When the official Connectors plugin is present, the manager dialog's MCP tab shows "Import to Connectors" for user-added servers. The import only adds this row when the official configuration has no existing server row with the same id or name: it synchronizes and checks the official configuration first, then unmounts the old dynamic mount and writes a profile patch row through the official `connectors` service; on success it removes the plugin entry. If an external writer concurrently modifies the target row or replaces the local source, or the plugin cannot prove ownership of the official row, the plugin keeps both configurations and the local source and returns `conflict` instead of rolling back and deleting externally changed rows; only this import's new row that is still completely unchanged after an in-lock synchronization check is conditionally cleaned up or disabled. A disabled source's conditional disable and source deletion happen under the same official lock; when the official capability does not support conditional transactions, the import is refused before any side effect. A disabled server is written enabled and starts briefly before the import switches it off conditionally; a disabled server that cannot start is refused and keeps its original state. Command and arguments follow the official form rules that trim surrounding whitespace; non-empty plain environment values are stored in the credentials service and written as credential references, while existing `${credential:...}` templates stay literal. Profile-configured servers cannot be imported.

- RPC: `manager.mcp.importToConnector` takes `{ serverName }`.
- Tool: `manager_mcp_import_to_connector`.

## 🧩 Per-Session Overrides

By default every session follows the global group toggles. A session can record its own selection in `sessions[sessionId].enabledGroupIds`: the override replaces the global set rather than extending it, an empty array injects no groups, and removing the entry restores inheritance. State files from older versions have no `sessions` field and are read as an empty object; reading and writing back keep the existing groups and MCP data.

- Tools: `manager_session_get` reports the calling session's override and effective groups; `manager_session_set` sets it, with `enabledGroupIds: null` restoring inheritance. Both act on the caller's own session.
- RPC: `manager.session.get` takes `{ sessionId }`; `manager.session.set` takes `{ sessionId, enabledGroupIds }`. Both return `{ override, effectiveGroupIds }`, where `override: null` means inheritance; unknown sessions or groups report `not-found`.
- UI: the header "Skills & MCP" button (gear icon) opens an anchored non-modal dialog with this session's group checkboxes, "Follow global", global group management, and the Connectors entry. It focuses the first control on open, keeps the normal Tab order, toggles with Enter or Space, and closes on Escape or an outside click while returning focus to the trigger. "Global group management" opens the centered wide manager dialog. The new-session "Skills" entry to the right of the mode selector reuses the same popover and write path under the "Session skills groups" title, with the same "Global group management" action at the bottom right; selecting it closes the popover before the manager opens, and the manager owns focus. When the session id is not available yet, the selection is staged and retried once after the id appears; a `not-found` write only marks that session unavailable and is not retried in a loop or shown as a popup error for the same session. The old session-group overlay is removed.

State writes are coordinated per state file path within one process: plugin reloads in the same profile/process share the commit queue and generation ownership, so old-generation queues, in-flight callbacks, and late writes reject with `stale-generation` and never overwrite a newer generation's confirmed state. Disk failures reject with `write-failed` and keep the previous state intact. This guarantee is limited to the same process/profile; no cross-process file lock is provided (atomic replacement still keeps the file intact).

## 🚦 Error Codes

RPC failures keep the legacy `error` string and add `code` plus optional `fields`. `fields` names the offending field and the received value.

| Code | Meaning | Trigger |
| --- | --- | --- |
| `invalid-args` | Invalid call arguments or a state conflict | Missing, mistyped, or out-of-range group / MCP arguments, e.g. non-boolean `enabled`, invalid `serverName`, unknown `transport`; adding an already managed MCP server, or removing or importing a profile-configured one |
| `not-found` | The referenced entity does not exist | Unknown group id, unknown sessionId, or unknown MCP `serverName` |
| `unavailable` | Official Connectors integration is unavailable | The official Connectors service is missing, or its configuration is unavailable in this profile |
| `conflict` | The official connector configuration changed | The official server rows changed after the revision was read |
| `refused` | Official Connectors refused the import | Name conflict, failed configuration validation, a row that cannot start, or a failed disable switch |
| `forbidden-origin` | The request origin is not allowed | Cross-origin RPC, a `null` Origin, URL userinfo, or a Host mismatch |
| `stale-generation` | The plugin generation was unloaded or replaced | An old-generation request or write tries to finish after unload/reload |
| `write-failed` | Persisting state failed | Unwritable directory or failed write/atomic replace; the existing file and memory stay at the last successful commit |
| `unknown-method` | Unknown RPC method | The requested RPC `method` is not registered, e.g. a typo or a removed method called by an older client |
| `internal` | Unclassified internal error | Any non-`McpError` failure or JSON body parsing error |

## 🛡️ Security Boundary

The RPC origin guard accepts same-authority requests: requests without an Origin are allowed; a present Origin must match the host and port of the request Host, after normalizing default ports and a trailing dot. Loopback addresses are no longer allowed on arbitrary ports. The comparison ignores the scheme, so the same host with a different scheme is accepted to support deployments that terminate TLS at a reverse proxy; DNS-rebinding protection relies on the platform's Host fence, and this guard is defense in depth, not a substitute for platform policy or a reverse proxy.

## 🧩 兼容性 / Compatibility

Since DSH 0.2.1 the compatibility gate prefers `engines.dsh`. This plugin declares **`engines.dsh: ">=0.2.3-alpha.3 <0.5.0-0"`** (`<0.5.0-0` excludes unverified future 0.5 and newer versions), keeps the dsh-mcp-client / dsh-tools peers at `>=0.2.3-alpha.3`, and has been checked on:

| DSH version | Status |
| --- | --- |
| 0.2.3-alpha.3 | ✅ Verified (historical: real registry probes / state and MCP RPC measurements) |
| 0.3.0-rc.4 | ✅ Regression: full tests, real registry probes, isolated install/load/uninstall |
| 0.4.0-alpha.1 | ✅ Historical adaptation: full tests, real v3 workspace registry and dsh-tools probes, isolated install/load/uninstall |
| 0.4.0-rc.2 | ✅ Target adaptation: Cordis 4.3.0 / DSH 0.4.0-rc.2 full tests, real Loader+stdio MCP mount/unmount and restart remount, isolated install, and headless Chromium UI verification |

> Only versions that were **actually run** are listed; untested versions are omitted. Real-host probes require a host-supported Node and the target DSH installation, with `DSH_PKG_ROOT` pointing at that installation's scoped package directory (see CONTRIBUTING); missing dependencies or import errors fail, and only probes with an explicit version condition may skip. DSH 0.4.0-rc.2 is an upstream rc prerelease: the row records that prerelease only. Formal 0.4.0 has not been released and was not tested. DSH 0.4.0-rc.2 hosts require Node `^24.22.3 || >=26.13.1`; the plugin itself still declares Node `>=18`, while CI and release run on host-supported Node 26.13.1 (CI also covers 24.22.3).

v0.5.6-beta.0 adapts to DSH 0.4.0-rc.2 and Cordis 4.3.0: `manager_skills_list` resolves workspace directories through `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` with the legacy `Workspace.path` fallback, reads preset-only project skills for idle workspaces through the host default preset scope, and skips a workspace with a missing environment with a warning; MCP unload handles synchronous `loader.remove`, asynchronous rejection, and disposal during mount. Releases use the existing `release.yml` only: `vX.Y.Z` publishes npm latest and a non-prerelease GitHub Release, `vX.Y.Z-beta.N` publishes npm `--tag beta` and a GitHub `--prerelease`, and other formats are rejected; no separate beta workflow is added. Since v0.4.1 the `engines.dsh` lower bound is **>=0.2.3-alpha.3** (tool registry API migration); v0.3.9 targeted DSH **0.1.5-rc.1+**, verified on **0.1.5-rc.1 / 0.1.5-rc.2 / 0.1.6-alpha.2 / 0.1.7-rc.1 / 0.1.7-rc.2 / 0.2.0-rc.1** (peer `>=0.1.7-rc.1`; the real dsh-tools registry probe passed; on 0.1.7-rc.2 the `manager.state.get` RPC returned as measured; on 0.2.0-rc.1 it passed the compatibility gate and loaded normally; 0.2.1-rc.1 passed the gate and 0.2.1-rc.2 passed the real dsh-tools registry probes); for older DSH releases (0.1.0-rc.x) use the last compatible npm version, **0.3.2**.

## 📄 许可证 / License

[MIT](LICENSE) © [SeverusZh](https://github.com/SeverusZh)
