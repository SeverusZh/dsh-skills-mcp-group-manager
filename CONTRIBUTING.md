# 贡献指南 · Skills & MCPs 分组管理器

感谢你愿意为本项目做出贡献！

> DeepSeek Harness 插件：分组管理 Skills、过滤模型技能目录、独立开关 MCP 服务器，左侧面板一键管理。

---

## 开始之前

- **环境**：Node.js **>= 18**（插件自身）；运行 DSH 0.4.0-rc.2 宿主探针与真实加载需宿主支持的 Node `^24.22.3 || >=26.13.1`（推荐 26.13.1）
- **包管理器**：**npm**（仓库带 `package-lock.json`） —— 请勿混用其它包管理器（会产生不同的依赖解析与锁文件）。
- **克隆与安装**：

  ```bash
  git clone https://github.com/SeverusZh/dsh-skills-mcp-group-manager.git
  cd dsh-skills-mcp-group-manager
  npm ci
  ```

## 本地开发

### 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm test` | 测试（`node --test`，20 个文件） |

### 目录结构

- `lib/` — 插件源码与产物（**无独立 `src/`，也无构建步骤**）
- `lib/index.js` — host 半入口
- `lib/client.js`、`lib/state.js`、`lib/store.js` — 客户端半
- `tests/` — 测试
- `cordis.patch.yml` — DSH 插件清单

## 测试要求

host 半与 client 半的逻辑改动都应附带测试。

- 提交 PR 前请**本地跑通全部命令**，并在描述里贴真实输出。
- **真实宿主探针前置**：需要宿主支持的 Node（DSH 0.4.0-rc.2 为 `^24.22.3 || >=26.13.1`，推荐 26.13.1）并已安装目标 DSH；探针默认读取 `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai`，其他安装用 `DSH_PKG_ROOT=/path/to/@deepseek-ai` 指向该安装的 scoped 包目录（含 `cordis`、`dsh-skill`、`dsh-tools` 等）。指定宿主的依赖缺失或导入失败会直接失败；只有带有明确版本依据的探针（如旧版 workspace registry）才允许跳过。

## 注意事项

- **本仓库没有构建步骤**：`lib/` 既是源码也是发布产物，直接改 `lib/` 即可。
- 改 host 半与 client 半要分别验证——两者是独立加载的，host 半正常不代表 client 半正常。

---

## DSH 版本兼容

本插件跑在 DeepSeek Harness（DSH）之上，**兼容性由 `package.json` 的 `engines.dsh` 决定**
（仅当插件未声明 `engines.dsh` 时才回退检查 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` peer），
不是靠文档承诺。

### 兼容门禁的机制

DSH 启动时会优先读取插件自身的 `engines.dsh`，按
**`semver.satisfies(运行时版本, 范围, { includePrerelease: true })`** 判定；任一条件不满足时，
DSH 会**跳过整个插件**（并在日志里提示可用 `dsh plugin allow-version` 做精确版本豁免）。

> 注意：`@deepseek-ai/cordis` **不参与**该门禁（前缀不匹配），所以不要靠它表达 DSH 兼容性。

### 范围写法

当前范围为 **`>=0.2.3-alpha.3 <0.5.0-0`**：

- `^0.2.3-alpha.3` 在 semver 里只覆盖 `0.2.x`，宿主每次跨 minor（如 0.3.0、0.4.0）都会重新触发门禁；
- 下界保持最低实测版本 `>=0.2.3-alpha.3`；
- 上界 `<0.5.0-0` 明确排除未验证的 0.5 及更高版本（含 `0.5.0-beta.0` 等预发布），避免无上限把未来大版本误纳入承诺。

改这个范围属于**对外承诺**，必须有实测支撑（见下）。

### `dsh.compatibility.dshReleases` 兼容矩阵

`package.json` 里的 `dsh.compatibility.dshReleases` 用于声明**逐版本**的兼容状态
（DSH 市场/收录方会读它）。填写纪律：

- **只填你真正实测过的版本**，标 `compatible`；
- 未实测的**不要填**，也不要标 `compatible`——宁可留空，不可虚标；
- 升级宿主后，先按上面的命令实测，再补矩阵条目。

## 提交与分支约定

- **commit 信息用中文**，说清「改了什么、为什么」；一个提交做一件事。
- **分支**：迁移/开发用 `dev-<DSH 版本>`（例如 `dev-0.2.1.alpha.2`）；**发版走 `main`**。
- 不要把 `main` 与 `dev-*` 互相强行同步——两者承担不同职责，落后/领先是正常状态。

## 维护者发布流程

统一由既有 `.github/workflows/release.yml` 在 `v*` tag 上发布（不新建 beta 工作流或其他发布脚本）：

1. 先校验 tag 只去掉一个 `v` 前缀后的原始字符串与 `package.json` 的 `version` 原始字符串完全一致，再以严格正则 `^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$` 判定格式（拒绝前导零、rc/alpha 等其他格式）。
2. 按版本格式分流：
   - 正式版本 `X.Y.Z`（无 `-`）：`npm publish --access public` 发默认 `latest`，创建非 prerelease GitHub Release；
   - 预发布 `X.Y.Z-beta.N`（`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-beta\.(0|[1-9]\d*)$`）：`npm publish --access public --tag beta`（绝不写 `latest`），创建 `--prerelease` GitHub Release；
   - 其他格式（如 `0.1.0-rc.0`、`01.2.3`、`1.2.3-beta.00`）直接报错拒绝，避免误入 `latest`。
3. 幂等与查询失败关闭：`npm view` 仅在明确 `E404` 时视为缺版，其余鉴权/服务/网络错误一律中止且不写入；查询成功时返回版本必须精确等于目标 `version` 才跳过 publish。`gh release view` 仅对明确 404/release not found 创建，已有 Release 必须非 draft 且 `isPrerelease` 与通道一致才跳过。npm 精确版本已存在时仍确保对应 GitHub Release 存在。
4. **beta 提交只 bump `package.json`，不写 CHANGELOG 段落**（正式版才写）。
5. 只使用 `secrets.NPM_TOKEN` 与 `github.token`，不引入其他凭据。

## 提 PR

- 一个 PR 只做一件事，范围尽量小。
- 在描述里讲**为什么**（动机 / 现象 / 根因），实现细节让 diff 自己说话。
- **附可复核的证据**：跑了什么命令、实际输出是什么。不要只写「已测试通过」。
- 改到 `peerDependencies` / 兼容矩阵的 PR，请附上对应宿主的实测结果。
- CI 必须全绿（有 CI 的仓库）。

## 许可证

本项目基于 **MIT** 许可证。提交贡献即表示你同意以相同许可证发布你的改动。

