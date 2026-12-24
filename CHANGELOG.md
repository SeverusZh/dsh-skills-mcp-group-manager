# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.5.6 - 2026-12-24

### Fixed

- 适配 DSH 0.4.0-alpha.1 的 v3 工作区注册表：`manager_skills_list` 通过 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` 解析工作区目录，活跃工作区仍按实时 agent 去重；保留旧版 `Workspace.path` 回退，缺失环境只跳过并记录警告，不影响其余工作区。
- 兼容性声明补充 0.3.0-rc.4 回归与 0.4.0-alpha.1 实测记录；明确 0.4.0 正式版尚未发布。
- 测试与 CI 覆盖 DSH 0.4.0-alpha.1 与 0.3.0-rc.4，宿主 Node 使用 26.13.1（CI 同时覆盖 24.22.3）；tag 发布流程使用 Node 26.13.1 并运行真实宿主探针。
- README 卸载说明注明 pnpm 11 等默认不执行依赖卸载脚本的环境需手动清理状态目录。

## 0.5.5 - 2026-12-16

### Added

- MCP 导入官方连接器：管理窗口 MCP 页为官方连接器存在时的用户新增服务器提供“导入官方连接器”选项；先卸载旧动态挂载，再通过官方 `connectors` 服务写入 profile 补丁行，成功后移除插件条目，失败时恢复旧挂载与状态；部分写入残留无法清理时错误中指明残留官方行，旧挂载不恢复且 state 保留。禁用服务器导入时先以启用状态写入并短暂启动，随后立即切换为关闭。
- 新增 RPC `manager.mcp.importToConnector` 与工具 `manager_mcp_import_to_connector`，仅支持用户新增的 MCP 服务器。
- 错误码新增 `unavailable`、`conflict`、`refused`。

## 0.5.4 - 2026-12-03

### Added

- 新会话入口：`Skills` 弹层底部新增 1px 分隔线与右对齐操作区，提供 ghost 按钮
  “全局分组管理” / `Global group management`；动作列表与头部弹层共用
  `sessionPopoverActions`，本入口只含全局管理一项，不引入连接器入口。
- 点击时序：先关闭弹层，再经既有 `OPEN_PANEL_EVENT` 打开居中管理窗口；关闭路径不还焦到
  已移除的触发按钮，避免抢走管理窗口的焦点。
- 测试：新增动作构成、打开事件载荷与关闭先于打开的时序用例；`npm test` 114 项全部通过。

## 0.5.3 - 2026-12-03

### Changed

- 新会话入口：图标改为与头部入口一致的 `GearIcon`（圆点加八条细射线），文案由“分组”改为
  `Skills`（英文同为 `Skills`）；入口弹层标题改为“会话Skills分组” / `Session skills groups`，
  头部弹层复用同一标题键，两处保持一致。

## 0.5.2 - 2026-12-02

### Added

- 居中宽幅管理窗口：由 primitives `Modal` 承载，宽 `min(960px, 100vw - 48px)`、高
  `min(720px, 100vh - 48px)`，`--dsw-radius-panel` 圆角、`--dsw-alias-bg-layer-2` 底色与
  `--dsw-elevation-prominent` 阴影，含遮罩、Escape 与焦点陷阱。
- 窗口结构：标题栏 + 分组 / MCP `SegmentedTabs` 工具行（搜索与新建）+ 左 264px 分组列表 +
  右详情（名称输入、启用开关、成员 / 候选多选）+ 底栏（打开连接器、脏状态、放弃 / 保存）；
  窄屏自动改为单栏。
- 窗口内连接器入口与跳转失败提示；关闭后焦点还给触发按钮。

### Changed

- 全局分组管理从左侧停靠面板迁移到居中窗口；`OPEN_PANEL_EVENT` 与 `detail.tab` 保留。
- 草稿模型：打开时拉取 state / skills / MCP，编辑只改本地，保存按差异调用既有 RPC，放弃重新加载。
- 删除交互：分组与 MCP 服务器改为行内二次确认，客户端不再使用 `window.confirm`。
- 控件全部改用 primitives（`Button`、`Checkbox`、`Switch`、`Input`、`SegmentedTabs`、`SegmentedControl`）。
- 头部入口图标恢复为此前版本的 `GearIcon`，文案保持 `Skills & MCP`；新会话入口图标保持不变。
- 测试：`npm test` 112 项全部通过；新增草稿差异、分组搜索过滤与 `openConnectorsTab` 的
  openTab / page store / DOM 分支用例。

### Fixed

- 连接器跳转：新增 `openConnectorsTab`，优先 `pluginNavigation.openTab`（特性探测），否则在
  `openList` 后用 `main` 槽 plugins 页 store 的 `setTab('connectors')` 并通过 `getSnapshot().tab`
  自检，最后回退到按标签文案点击 DOM 标签；头部弹层与设置页的连接器入口改调该函数，
  `openPluginsPage` 只保留 `openList`，去掉反向兜底。此前 `openBundle` 会落到连接器 bundle
  详情页，而不是插件页的“连接器”标签。

### Removed

- 左侧停靠面板及其自绘 tabs / button / switch / input 样式、停靠几何计算与 localStorage 自动打开。
## 0.5.1 - 2026-12-02

### Added

- 原生头部入口：`Skills & MCP` 按钮改用 primitives `Button`，打开锚定的非模态
  dialog，提供会话分组、全局分组管理与连接器入口；连接器入口仅在检测到官方
  `plugins.tab#connectors` 时出现。
- 设置分区 `settings.section`：id `skills-mcp`、order 40，注册本地化标题与图标；
  页面用 `SegmentedControl` 管理分组 / MCP / 连接器，分组改动支持保存与丢弃。
- 连接器适配：通过 slots 查询并订阅 `plugins.tab`，连接器存在时隐藏 MCP 分段，
  提供跳转提示；头部入口同步追加连接器入口。
- 设置页跳转：没有公开的“打开某个设置分区”客户端服务；入口的全局分组管理
  在第一期沿用旧浮动面板，设置页由 Settings 导航进入。
- 新会话预选：在 `conversation.hero.options` 注册紧凑入口，首条消息前即可选择
  本会话分组；未拿到会话或写入返回 `not-found` 时客户端暂存，会话出现后只重试一次。
- 头部入口合并：会话分组复选、跟随全局、全局分组管理与连接器入口收进同一个
  原生 dialog；两个入口共用复选框行组件与覆盖写入逻辑。

### Changed

- 全局分组管理从浮动面板迁移到设置页，控件改用原生 `Switch`、`Checkbox`、`Button`。
- 会话分组改为勾选即时写入，不再维护弹层草稿 / 保存 / 丢弃。
- 本地化：三处 slot label 改为 thunk，补齐英文单复数，中文术语统一为“技能”；
  新增头部弹层、设置页与连接器提示文案。

### Fixed

- 会话分组选择从 `Menu` 改为锚定触发按钮的非模态 `role="dialog"` 弹层；
  内部使用原生 `Checkbox`/`Button`，打开聚焦首个控件，Tab 按 DOM 顺序移动，
  Enter/Space 切换，Escape 或外部点击关闭并还焦，修复旧菜单焦点模型不识别复选框的问题。
- 设置页跳转连接器或 Plugins 前调用 `settings.section` 的 `close`，先关闭
  设置弹窗再导航。
- 补弹层的“会话分组”标题与设置页成员区标题，使用已有的本地化键。
- 窄视口：弹层宽度限制为 `min(320px, 100vw - 16px)`，打开与 resize 时测量
  触发按钮与弹层并用 `clampPopoverLayout` 夹到 8px 边距，空间不足时翻到上方；
  hero 入口在 480px 以下隐藏文字标签，仅保留图标。
- 写入期间不再禁用复选行，弹层标记 `aria-busy` 并拦截重复切换；写入结束后若
  焦点已离开弹层，恢复到最后聚焦的分组行。
- 焦点离开弹层与触发按钮时关闭弹层并按现有规则还焦，避免 Tab 最后一项后焦点
  落在 body 而弹层仍打开。

### Removed

- 移除旧的会话分组 overlay、`SESSION_EVENT` 事件通道及其样式，避免与弹层交互并存。

## 0.5.0 - 2026-12-02

### Added

- 技能挑选器覆盖全部已注册工作区：并集 `workspaceRegistry.list()` 的工作区目录与
  活动 agent 的 cwd，按技能名去重；单工作区读取失败仅告警跳过，枚举并发执行。
  `workspaceRegistry` 保持可选访问，不再作为必需注入。
- 会话级分组覆盖：`sessions[sessionId].enabledGroupIds` 替换该会话的全局启用
  集合，支持继承、覆盖与清除；新增 `manager_session_get/set` 工具与
  `manager.session.get/set` RPC，旧状态文件无 `sessions` 字段时无损迁移。
- 会话头部分组选择 UI：头部按钮打开当前会话的弹层，支持跟随全局、分组复选、
  保存覆盖与恢复继承；已归档或非活动会话降级为只读提示，关闭弹层丢弃未保存改动。

### Changed

- RPC 失败信封新增稳定错误码与可选字段：`McpError(code, message, fields)` 区分
  `invalid-args` / `not-found`，同时保留旧 `error` 字符串；group 参数校验与未知
  id 错误携带字段级细节。

### Fixed

- MCP 工具与状态校验统一抛出结构化错误：`invalid-args` 携带问题字段与收到的值，
  未知 serverName 归 `not-found`；README 增加错误码枚举表。

### Security

- RPC 路由校验请求来源：仅放行无 Origin、回环 Origin 或与请求 Host 同源的 Origin，
  拒绝 `null` 与 userinfo 走私，跨源返回 403 `forbidden-origin`。该改动为纵深防御。
- 收紧 RPC 来源守卫：回环 Origin 不再按任意端口放行，改为与请求 Host 同
  authority 比较；同 host 不同 scheme 保持放行，以支持反向代理终止 TLS。

## 0.4.1 - 2026-11-29

### 修复

- **MCP 限制被后续 tools/change 解除**：deny 重算改读未过滤的 `ctx.tools.getAll()`，
  避免从已过滤的 agent 视图得到空 deny 后撤销限制；根注册表不可用时保留现有
  限制并记录告警，不再 fail-open。
- 真实 dsh-tools registry 探针补充第二次 `tools/change` 回归断言。

## 0.4.0 - 2026-11-29

### 兼容性

- **DSH 0.2.3-alpha.3**：`ctx.tools.schemas()` 已移除，改用 `getAll(scope)`；
  根注册表不可用时降级为空清单，不再中断插件装载与 MCP 限制重算。
- `engines.dsh` 提升到 `>=0.2.3-alpha.3`，React 声明放宽到 19。
- 本机 alpha.3 隔离实例：52 项测试、状态与 MCP RPC 实测可用。

## 0.3.9 - 2026-10-19

### 新增

- **管理面板按 DSH 官方设计语言重做**：统一 `--dsw-*` 主题 token、11/12/13/14 字号阶梯、6/8/12 圆角与 token 阴影；标题栏、分段标签、分组卡、MCP 服务器行与新增表单重新排版，分组名与成员数改为纵向层级，服务器元信息独立一行。
- 面板补齐加载骨架、错误提示、空状态与统一焦点环，亮暗主题均自适应。

### 修复

- 移除样式表中的硬编码颜色、自定义阴影与已不存在的旧版 token 名（此前多数变量仅靠浅色回退值渲染，暗色主题下对比度不足）。

### 文档

- README 与贡献指南标题规范化，版本引用同步至 0.3.9。

## 0.3.8 - 2026-10-17

### Compatibility

- **DSH 0.2.1-rc.1 / rc.2**: added `engines.dsh: ">=0.1.7-rc.1"` (the 0.2.1 gate
  prefers it over peer ranges) and compatibility-matrix entries for both releases.
  The `@deepseek-ai/dsh-mcp-client` / `@deepseek-ai/dsh-tools` peers stay at the
  open-ended `>=0.1.7-rc.1`, and the `dsh.client.inject` package list is unchanged.
- **Verified**: all 52 tests pass, including both real-Cordis probes against the
  installed 0.2.1-rc.2 `dsh-tools` / `dsh-skill` / `dsh-scope` packages; the
  compatibility gate passes for 0.2.1-rc.1 and 0.2.1-rc.2. Added explicit
  rc.1 devDependencies used by the probe suite (`--legacy-peer-deps`).

## 0.3.7 - 2026-09-29

### Compatibility

- **DSH 0.2.0-rc.1 support**: widened both `@deepseek-ai/dsh-*` `peerDependencies` ranges
  (`dsh-mcp-client`, `dsh-tools`) from `^0.1.7-rc.1` to the open-ended `>=0.1.7-rc.1`.
  DSH 0.2.0-rc.1 adds a plugin compatibility gate that runs an `includePrerelease` semver
  check over every `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` peer; the old `^0.1.7-rc.1`
  range does not match 0.2.0-rc.1 and causes the whole bundle to be skipped
  (`skipping profile bundle`), while `>=0.1.7-rc.1` satisfies both 0.1.7-rc.2 and
  0.2.0-rc.1. `@deepseek-ai/cordis` is not part of the gate and is unchanged.
- Verified by a real load on **0.2.0-rc.1** (plugin loads cleanly, no gate skip);
  `dsh.compatibility.dshReleases` gains `"0.2.0-rc.1": "compatible"` and the README
  badge / compatibility note are updated.

## 0.3.6 - 2026-09-27

### Fixed

- **Removed the retired `@deepseek-ai/dsh-client-runtime` from `dsh.client.inject`.**
  That package's last npm release is `0.1.1-rc.2` and it is absent from the DSH
  0.1.7-rc.2 install tree, so the client half was declaring a dependency on a
  module that can never resolve (the client half would wait forever). It appeared
  only in that single manifest entry — the source has zero references — so the
  removal is safe. The other three inject entries (`@deepseek-ai/dsh-client-locale`,
  `@deepseek-ai/dsh-client-ui-conversation`, `@deepseek-ai/dsh-client-ui-layout`)
  all resolve at 0.1.7-rc.2 and are unchanged.
- Verified: `node --test` → 50 pass / 0 fail (2 skipped);
  `evaluatePluginCompatibility()` at runtime 0.1.7-rc.2 → PASS.

## 0.3.5 - 2026-09-25

### Changed

- **DSH 0.1.7-rc.1 / 0.1.7-rc.2 compatibility.** `peerDependencies` for
  `@deepseek-ai/dsh-mcp-client` and `@deepseek-ai/dsh-tools` move from
  `^0.1.5-rc.1` to `^0.1.7-rc.1`; `dsh.compatibility.dshReleases` gains
  `"0.1.7-rc.1"` / `"0.1.7-rc.2": "compatible"`; README badges and the
  compatibility note are updated. Verified by a real load on 0.1.7-rc.1 and
  0.1.7-rc.2 (host entry active, zero errors, no pending), plus the
  `manager.state.get` RPC probe returning live state on 0.1.7-rc.2. The
  0.1.7-rc.1 → rc.2 official API delta removes/renames nothing (additive only),
  so no source adaptation was required.

### Verified: no source change required

- The MCP client schema this plugin mounts (`mcpClientConfig`: `transport` /
  `serverName` / `command` / `args` / `env` / `toolCallTimeoutMs` /
  `failOnStartupError`; streamable-http: `url` / `headers`) is unchanged in
  `@deepseek-ai/dsh-mcp-client@0.1.7-rc.1`, so the dynamic MCP mount and the
  loader `create(id, …)` / `remove(id)` calls remain valid.
- The host contracts it consumes — `agent/created` (`{ agent }`),
  `agent/disposed`, `tools/change`, `internal/service`, `ctx.loader.entries()`,
  `ctx.tools.restrict({ deny })`, and the `webServer` prefix route — are all
  present and unchanged in 0.1.7-rc.1.

## 0.3.4 - 2026-09-22

### Added

- **`dsh.compatibility` declaration (DSH STORE listing contract).** A new
  `compatibility` block under the `dsh` field (the existing `bundle` and
  `client` entries are unchanged) declares per-release compatibility through
  `dshReleases`: `0.1.5-rc.1`, `0.1.5-rc.2` and `0.1.6-alpha.2` are all marked
  `compatible` — the plugin was actually loaded and run on all three, with no
  errors. Releases that were not tested are deliberately left unlisted (the
  scanner treats them as `unknown`).
- `node` is declared as `>=18`, matching the existing `engines.node` field.

## 0.3.3 - 2026-09-04

### Fixed

- **alpha.4 compatibility: peer ranges no longer match nothing.** The
  `@deepseek-ai/dsh-mcp-client` / `@deepseek-ai/dsh-tools` peer ranges were
  `^0.1.0`, which matches NO published version (every published version is a
  prerelease, and the semver prerelease rule excludes them), so `npm install`
  failed with `ETARGET`. Both ranges are now `^0.1.2-alpha.4`, and the tree
  installs cleanly against the alpha.4 scoped packages without
  `--legacy-peer-deps`.
- **alpha.4 layer split: the skill-catalog allowlist now filters agent-plane
  skills.** In alpha.4 the user-dsh/project skill providers live in the agent
  layer while the shadow catalog provider used to read only the global layer,
  so skills served by the agent plane (e.g. `~/.dsh/skills`) could no longer
  be suppressed by disabling a group. The shadow provider now unions the
  global view with the agent's raw view (re-entrancy-guarded) and emits
  double-false invocation candidates for every disallowed name — while
  leaving enabled agent-plane skills to their filesystem provider so body
  loading keeps working.

### Added

- `tests/probe-real-tools-registry.test.mjs`: real-Cordis probe driving the
  manager through the REAL `@deepseek-ai/dsh-tools` registry — registration
  with output-schema validation, a mutation-tool execution through the real
  dispatch pipeline, per-agent `tools.restrict({ deny })` for a disabled MCP
  server, agent-plane skill-body loading, and the group allowlist flip on a
  real `@deepseek-ai/dsh-skill` registry.
