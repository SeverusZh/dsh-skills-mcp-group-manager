<div align="center">

# 🗂️ DeepSeek Harness Skills & MCPs 分组管理器

**DSH 插件:分组管理 Skills、过滤模型技能目录、独立开关 MCP 服务器,宽幅管理窗口与原生弹层**

[![npm version](https://img.shields.io/npm/v/dsh-skills-mcp-group-manager?style=flat-square&logo=npm)](https://www.npmjs.com/package/dsh-skills-mcp-group-manager)
[![npm downloads](https://img.shields.io/npm/dm/dsh-skills-mcp-group-manager?style=flat-square&logo=npm)](https://www.npmjs.com/package/dsh-skills-mcp-group-manager)
[![license](https://img.shields.io/npm/l/dsh-skills-mcp-group-manager?style=flat-square)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D18-brightgreen?style=flat-square&logo=node.js)](package.json)
[![GitHub release](https://img.shields.io/github/v/release/SeverusZh/dsh-skills-mcp-group-manager?style=flat-square&logo=github)](https://github.com/SeverusZh/dsh-skills-mcp-group-manager/releases)
[![GitHub stars](https://img.shields.io/github/stars/SeverusZh/dsh-skills-mcp-group-manager?style=flat-square&logo=github)](https://github.com/SeverusZh/dsh-skills-mcp-group-manager)
[![DSH](https://img.shields.io/badge/DSH-0.1.7--rc.1%20%2F%200.2.1--rc.1-blue?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

</div>

A DSH plugin that groups Skills, filters the model skill catalog, toggles MCP servers independently, and manages everything from a left panel.

---

## ✨ 功能特性 / Features

- **🎯 Skill 分组 / Skill Groups** — 创建/重命名/删除分组,分组可折叠;成员与挑选器均为列表 + 多选,支持搜索过滤后的全选/全不选与批量增删。
- **🧠 注入过滤 / Injection Filtering** — 上下文只注入启用分组中出现的 Skill(并集去重,一次一个);未分组 Skill 默认不注入;切换分组实时刷新目录。
- **🔌 MCP 管理 / MCP Management** — 枚举全部 MCP 服务器(profile 配置 + 用户新增),独立开关;用户新增的 MCP 动态挂载并持久化,重启自动恢复。官方连接器存在时,可在管理窗口把用户新增的服务器导入官方连接器配置。
- **💾 持久化 / Persistence** — `~/.dsh/mcp-skill-manager/state.json`(原子写),下次会话默认沿用上次分组设置。
- **🖥️ UI** — 头部按钮打开锚定弹层：本会话分组复选、跟随全局、全局分组管理与连接器入口；弹层为 `role="dialog"` 的非模态层，Escape 或外部点击关闭并把焦点还给触发按钮。新会话模式选择器右侧的“Skills”入口复用同一套弹层内容，弹层标题为“会话Skills分组”；该弹层底部以 1px 分隔线收束，右下角提供“全局分组管理”动作，点击先关闭弹层再由 `OPEN_PANEL_EVENT` 打开管理窗口，关闭路径不还焦到已移除的触发按钮，避免抢走窗口焦点。全局分组管理为居中宽幅模态窗口（约 960×720，左列表右详情，底栏保存 / 放弃）：打开时拉取快照，编辑只改本地，保存按差异调用既有 RPC，放弃重新加载；删除在行内二次确认。设置分区 `settings.section`（`skills-mcp`）保留分组 / MCP / 连接器分段。连接器入口直接打开插件页的“连接器”标签。

## 🖼️ 界面预览 / Screenshots

管理窗口为居中模态层：标题栏、分组 / MCP 工具行、左侧分组列表与右侧详情、底栏保存与放弃；会话弹层保持锚定非模态形态。预览截图待随新版界面重新采集。

## 📦 安装 / Install

```bash
# 单命令安装(无需其他步骤)
dsh plugin --profile web add dsh-skills-mcp-group-manager

# 重启 web profile 进程后生效(当前 GUI 由 dsh web 提供,重启后刷新页面)
```

> **为什么无需额外步骤?** 宿主半插件零外部包依赖(仅 Node 内置模块与本地模块),`dsh plugin add` 的 `link:` 安装即可直接解析,无需符号链接或构建步骤。

## 🗑️ 卸载 / Uninstall

```bash
dsh plugin --profile web remove dsh-skills-mcp-group-manager
```

插件状态位于实际 `DSH_HOME` 下的 `mcp-skill-manager/` 目录（未设置 `DSH_HOME` 时为 `~/.dsh/mcp-skill-manager/`）。包管理器执行 `postuninstall` 脚本（`scripts/cleanup.mjs`）时会按实际 `DSH_HOME` 删除该目录；pnpm 11 等默认不执行依赖卸载脚本的环境下，`dsh plugin remove` 只移除插件本身，状态目录会保留。此时请确认实际 `DSH_HOME` 后手动删除其中的 `mcp-skill-manager/` 目录，或运行 `node <插件安装目录>/scripts/cleanup.mjs`。

## 🧱 组成 / Structure

| 文件 | 说明 |
| --- | --- |
| `lib/index.js` | Host 半插件:状态模型、skill 目录过滤(shadow provider `skill-manager-filter`)、MCP 枚举/restrict/动态挂载(经 loader)、15 个 `manager_*` 工具、RPC 路由 `/plugins/dsh-skills-mcp-group-manager/rpc` |
| `lib/client.js` | Client 半插件:居中管理窗口 + 原生头部弹层 + 新会话预选 + 设置页 |
| `lib/state.js` | 纯状态逻辑(零依赖) |
| `lib/store.js` | 状态存储(原子写 + 跨代序列化提交 + 容错读取) |
| `lib/state-coordinator.js` | 同进程同 profile 跨插件的状态代际与提交协调(写失败可见、旧代写入拒绝) |
| `lib/mcp-lifecycle.js` | 动态 MCP 条目所有权、跨模块唯一 ID、就绪检查与共享收尾 |
| `scripts/cleanup.mjs` | `postuninstall` 清理脚本 |
| `cordis.patch.yml` | bundle 补丁,把插件行插入宿主组合 |

## 🛠️ 工具 / Tools

`manager_groups_list/create/delete/rename/set_enabled/add_skill/remove_skill`、`manager_skills_list`、`manager_session_get/set`、`manager_mcp_list/toggle/add/remove/import_to_connector`。

## 🔌 导入官方连接器 / Import to Connectors

官方连接器存在时，管理窗口的 MCP 页会为用户新增的服务器显示“导入官方连接器”。导入仅在官方配置里没有同 id 或同名的现有服务器行时新增本次行：先同步并核对官方配置，再卸载旧动态挂载，通过官方 `connectors` 服务写入 profile 补丁行；成功后移除插件条目。若外部并发修改了目标行、替换了本地源或插件无法证明对官方行的所有权，插件会保留双方配置与本地源并返回 `conflict`，不再回滚删除外部改动过的行；仅对经锁内同步核对仍完全未变的本次新插入行执行条件清理或条件禁用。禁用状态的条件禁用与源删除在同一官方锁内完成；官方能力不支持条件事务时会在产生任何副作用前拒绝导入。已禁用的服务器导入时仍会先以启用状态写入并短暂启动，随后条件切换到关闭；无法启动的禁用服务器会被拒绝导入并保留原状态。命令与参数按官方连接器表单规则去除首尾空白，非空普通环境变量值存入凭据服务并写成凭据引用，已有的 `${credential:...}` 模板保持原样。profile 配置的服务器不可导入。

- RPC：`manager.mcp.importToConnector` 接收 `{ serverName }`。
- 工具：`manager_mcp_import_to_connector`。

## 🧩 会话级分组覆盖 / Per-Session Overrides

默认所有会话沿用全局分组启用状态。需要让单个会话使用不同分组集合时，可在状态文件的 `sessions[sessionId].enabledGroupIds` 记录覆盖：覆盖是替换而非并集，空数组表示该会话不注入任何分组，删除条目即恢复继承。旧版状态文件没有 `sessions` 字段时按空对象处理，读取与写回都不会丢失既有分组与 MCP 数据。

- 工具：`manager_session_get` 读取当前会话的覆盖与生效分组；`manager_session_set` 设置当前会话的覆盖，`enabledGroupIds` 传 `null` 恢复继承。两者都作用于调用方自己的会话。
- RPC：`manager.session.get` 接收 `{ sessionId }`，`manager.session.set` 接收 `{ sessionId, enabledGroupIds }`；返回 `{ override, effectiveGroupIds }`，`override` 为 `null` 表示继承，未知会话或分组返回 `not-found`。
- 界面：会话头部“Skills & MCP”按钮（齿轮图标）打开锚定弹层；内部是本会话分组复选、“跟随全局”、全局分组管理与连接器入口。弹层为 `role="dialog"` 的非模态层，打开时聚焦首个控件，Tab 按原生顺序移动，Enter/Space 切换，Escape 或点击外部关闭并把焦点还给触发按钮。“全局分组管理”打开居中宽幅管理窗口。新会话模式选择器右侧的“Skills”入口复用同一弹层与写入逻辑，弹层标题为“会话Skills分组”，底部右侧同一位置提供“全局分组管理”；点击后先关闭弹层再打开管理窗口，焦点由管理窗口接管。会话 ID 尚未就绪时暂存选择并在 ID 出现后重试一次；写入返回 `not-found` 时只把该会话标记为不可用，不在同一会话上循环重试或弹错。旧会话分组 overlay 已移除。

状态写入按实际状态文件路径在同进程内协调：同一 profile/进程的插件重载共享写队列与代际归属，卸载或替换后旧代队列、在途回调和迟到写入会以 `stale-generation` 拒绝，不会覆盖新代已确认状态；落盘失败以 `write-failed` 返回并保留既有状态。此保证限于同进程同 profile，不提供跨进程文件锁（原子替换仍防止文件损坏）。

## 🚦 错误码 / Error Codes

RPC 失败信封保留 `error` 字符串，并附 `code` 与可选的 `fields`。`fields` 给出问题字段及收到的值，便于定位调用错误。

| 错误码 | 含义 | 触发场景 |
| --- | --- | --- |
| `invalid-args` | 调用参数不合法或状态冲突 | group / MCP 参数缺失、类型错误或取值越界，如 `enabled` 非布尔、`serverName` 不合法、`transport` 未知；重复添加已管理的 MCP 服务器、删除或导入 profile 配置的服务器 |
| `not-found` | 引用的实体不存在 | 未知 group id、未知 sessionId、未知 MCP `serverName` |
| `unavailable` | 官方连接器集成不可用 | 官方 Connectors 服务缺失，或其配置在当前 profile 不可用 |
| `conflict` | 官方连接器配置已变化 | 读取 revision 后官方服务器行发生变化 |
| `refused` | 官方连接器拒绝导入 | 名称冲突、配置校验失败、行无法启动或禁用切换失败 |
| `forbidden-origin` | 请求来源不被允许 | RPC 跨源请求、Origin 为 `null`、Origin 带 userinfo 或与请求 Host 不一致 |
| `stale-generation` | 插件代际已卸载或被替换 | 卸载/重载期间旧代未完成请求或旧代写入尝试提交 |
| `write-failed` | 状态落盘失败 | 目录不可写、写入或原子替换错误；既有文件与内存状态保持上一次成功提交 |
| `unknown-method` | 未知 RPC 方法 | 请求的 RPC `method` 未注册，如方法名拼写错误或旧客户端调用已移除的方法 |
| `internal` | 未分类的内部错误 | 非 `McpError` 的其他失败或请求体 JSON 解析失败 |

## 🛡️ 安全边界 / Security Boundary

RPC 来源守卫按同 authority 放行：无 Origin 的请求放行；带 Origin 的请求必须与请求 Host 的 host 与 port 一致，默认端口与尾点先归一化，回环地址也不再按任意端口放行。比较不包含 scheme，因此同 host 不同 scheme 的请求会被接受，这是为支持在反向代理终止 TLS 的部署而保留的取舍；DNS 重绑定防护依赖平台层的 Host 栅栏，本守卫只作纵深防御，不能替代平台策略或反向代理。

## 🧩 兼容性 / Compatibility

DSH 0.2.1 起兼容门禁优先读取 `engines.dsh`。本插件声明 **`engines.dsh: ">=0.2.3-alpha.3 <0.5.0-0"`**（`<0.5.0-0` 排除未验证的未来 0.5 及更高版本），dsh-mcp-client / dsh-tools peer 同步收敛到 `>=0.2.3-alpha.3`，并已核对：

| DSH 版本 | 状态 |
| --- | --- |
| 0.2.3-alpha.3 | ✅ 已实测兼容（历史记录：真实 registry 探针 / 状态与 MCP RPC 实测） |
| 0.3.0-rc.4 | ✅ 回归：全量测试与真实 registry 探针、隔离安装加载卸载 |
| 0.4.0-alpha.1 | ✅ 历史适配：全量测试、真实 v3 workspace registry 与 dsh-tools 探针、隔离安装加载卸载 |
| 0.4.0-rc.2 | ✅ 目标适配：Cordis 4.3.0 / DSH 0.4.0-rc.2 全量测试、真实 Loader+stdio MCP 挂载卸载与重启重挂、隔离安装与无头 Chromium UI 实测 |

> 只列出**实际跑过**的版本；未实测的不列。运行真实宿主探针需宿主支持的 Node 与目标 DSH 安装，并用 `DSH_PKG_ROOT` 指向该安装的 scoped 包目录（详见 CONTRIBUTING）；依赖缺失或导入失败会直接失败，只有带明确版本依据的探针才允许跳过。DSH 0.4.0-rc.2 是上游 rc 预发布版本，上表只记录该预发布版本的实测结果；正式 0.4.0 尚未发布，本版本未做正式版测试。DSH 0.4.0-rc.2 宿主要求 Node `^24.22.3 || >=26.13.1`；插件自身仍声明 Node `>=18`，CI 与发布使用宿主支持的 Node 26.13.1（CI 同时覆盖 24.22.3）。

v0.5.6-beta.0 适配 DSH 0.4.0-rc.2 与 Cordis 4.3.0：`manager_skills_list` 通过 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` 解析工作区目录并保留旧版 `Workspace.path` 回退，空闲工作区通过宿主默认 preset scope 读取仅 preset 挂载的真实项目技能，缺失环境只跳过并告警；MCP 卸载兼容同步 `loader.remove`、异步拒绝与创建中卸载。发布统一由既有 `release.yml` 处理：`vX.Y.Z` 发 npm latest 与非 prerelease GitHub Release，`vX.Y.Z-beta.N` 发 npm `--tag beta` 与 `--prerelease`，其他格式直接拒绝；不新建 beta 工作流。v0.4.1 起 `engines.dsh` 下界为 **>=0.2.3-alpha.3**（工具注册表 API 迁移）；v0.3.9 支持 DSH **0.1.5-rc.1+**，已在 **0.1.5-rc.1 / 0.1.5-rc.2 / 0.1.6-alpha.2 / 0.1.7-rc.1 / 0.1.7-rc.2 / 0.2.0-rc.1** 实测（peer `>=0.1.7-rc.1`，真实 dsh-tools registry 探针通过；0.1.7-rc.2 上 `manager.state.get` RPC 实测返回；0.2.0-rc.1 上通过新的兼容性门禁并正常加载；0.2.1-rc.1 兼容门禁与 52 项测试通过，0.2.1-rc.2 上真实 dsh-tools registry 探针 52/52 通过）；旧版 DSH（0.1.0-rc.x）请使用最后兼容的 npm 版本 **0.3.2**。

## 📄 许可证 / License

[MIT](LICENSE) © [SeverusZh](https://github.com/SeverusZh)
