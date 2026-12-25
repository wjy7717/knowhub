# knowhub

Qwen Code 扩展：**群即知识库**。内置精简 IM 层（`src/im/`，直接使用官方 `tinode-sdk` `>=0.25.0`、实测 0.25.5，2026-12-24 方案 C 起不再依赖 `agent-tinode`），提供 14 个 `memory_*` MCP 工具（stdio），把知识以群消息形式存取、分享、更新、浏览、发现与自动召回；并自带写/读分离 skills（`manage` / `recall`：recall 前台派 `knowhub-recall` subagent 执行只读召回）、入口路由 skill `ask`、扩展 subagent `agents/knowhub-recall`（`model: fast`、只读 `memory_browse`）、16 个 `/knowhub:*` 斜杠命令（含 `/knowhub:login` 自检引导）、登录/登出 CLI、配置自检 CLI 与 statusLine 呈现。

## 环境要求

- **Node ≥ 23.4**（宿主提供；`node:sqlite` 免标志、内置全局 WebSocket）
- 一个可访问的 **Tinode 服务端**（账号在服务端侧人工预建）

## 安装与发布

- 本仓是独立 git 发布工程（仓库：`https://github.com/wjy7717/knowhub.git`），`dist/` 入库（git 安装不会自动构建），`node_modules/` 忽略。
- 安装：`qwen extensions install https://github.com/wjy7717/knowhub.git`。
- **git 安装/更新后需在扩展目录执行 `npm install --omit=dev`**（安装运行依赖 `@modelcontextprotocol/sdk`、`zod`、`tinode-sdk`）。
- 本地链接（开发）：按 extension-creator 的 Linking Approval Procedure 先取得用户批准，再运行 `qwen extensions link <knowhub 绝对路径>`（**已于 2026-12-24 执行**：`qwen extensions list` 已列出 `knowhub 知识库 (0.1.0)`，含 16 个 `/knowhub:*` 命令、3 个 skills（manage/recall/ask）、1 个 subagent（`knowhub-recall`）、1 个 MCP server；MCP stdio `tools/list` 返回 14 个 `memory_*` 工具；`ask`/`knowhub-recall`、`/knowhub:discover`、`memory_discover_libs` 为 2026-12-25 新增；`/knowhub:register` 已改为 `/knowhub:login`，需重启会话/重新 link 后出现在技能/子代理/工具列表）。
- `package.json` 的 `files` 白名单：`dist`、`skills`、`commands`、`agents`、`qwen-extension.json`、`README.md`（不含 `package-lock.json` 与 `tests/`；npm 始终附带 `package.json`）。
- `prepublishOnly` = `npm run build && npm run test:smoke`。
- **依赖 `tinode-sdk` `>=0.25.0`（npm registry；2026-12-25 从固定 `0.25.5` 放宽，锁文件实测仍解析 `0.25.5`）**；2026-12-24 方案 C 起解除对 `agent-tinode` 的依赖（本地 `agent-tinode/` 目录已删除，远端仓库保留）。放宽评估：适配器用到的 SDK API 最晚 v0.17.6 已齐备、核心传输/会话/删除行为 0.20→0.25 不变；但消息格式依赖的 `Drafty.parse` 字素解析 v0.22.13 才引入、URL/实体安全修复 v0.25.4 才有，适配器按 0.25.5 调校且仅 0.25.5 实测——`>=0.25.0` 放行的 0.25.0–0.25.3 与未来 0.26+ 均未验证，升级后需复跑冒烟/真机。
- 提交前确认无凭据 / api_key / salt 入库（本仓无硬编码密钥）。

## 登录 / 注册 / 注销 / 登出 CLI

编译产物 `dist/cli.js` / `dist/login.js` / `dist/check.js`，在 knowhub 目录运行：

```bash
node dist/cli.js check
node dist/login.js [--api-key K] [--ws-url U] [--login L]
node dist/cli.js register [--api-key K] [--ws-url U] [--login L] [--tag T]...
node dist/cli.js delete-account [--uid U] [--api-key K] [--ws-url U]
node dist/cli.js logout [--uid U]
node dist/cli.js project-name <name> [--workspace W]
```

- **`check`**（`src/check.ts`，也可直接 `node dist/check.js`）：只读本地配置、不联网、不打印密钥的配置自检。检查 api_key、`~/.qwen/knowhub/im.credentials.json` 的 `serverUrl`、登录账号与凭据；输出 `结论：需要配置服务器` / `需要登录` / `配置正常` 与下一步命令，供 `/knowhub:login` 引导用户配置服务器或登录。
- **`login`**（纯 TS 导引程序 `src/login.ts` → `node dist/login.js`，等价 `node dist/cli.js login`）：交互启动时提示按 `Ctrl+F` 把键盘输入焦点切到当前 shell，并给出独立终端运行方式 `cd <knowhub 目录> && node dist/login.js`；若已配置 `serverUrl`，先展示含端口的完整 URL 并询问是否需要修改；答否则沿用该 URL 并跳过服务器 IP、端口两个配置环节；修改或首次配置时依次填写服务器 IP、服务器端口（默认 6060，自动拼成 `ws://<IP>:<端口>/v0/channels`），随后填写用户名、密码。**api_key 不由用户提供**，按 `--api-key`、`KNOWHUB_API_KEY`、`~/.qwen/knowhub/config.json`、编译时内置 key 顺序读取。
  - 服务器连接成功但登录返回 401 时提示「账号不存在或密码错误」并询问是否注册该账号（默认不注册，回车即否）；答 `y` 则调用 `register()` 建号并登录，账号已存在返回 409 时提示核对密码；不注册或 409 后 **重新输入用户名/密码**，不重新询问服务器配置；重试时用户名直接回车结束并保留原登录错误。
  - 参数优先级：`--api-key` > env `KNOWHUB_API_KEY` > 已存 `~/.qwen/knowhub/config.json` > 编译时内置 key；`--ws-url` > env `TINODE_WS_URL` > 交互询问服务器 IP/端口（已有 `serverUrl` 作为默认值）；`--login` > env `TINODE_LOGIN` > 交互输入；非 TTY 无参数时回落已存 `serverUrl`。
  - **密码隐藏输入**（TTY raw 无回显；服务器 IP、端口、用户名可见输入）；密码非 TTY 可回落 env `TINODE_PASSWORD`（否则报错不挂起）。
  - 服务器地址与用户 token **同存于 `~/.qwen/knowhub/im.credentials.json`**：顶层 `serverUrl` 保存 `ws://host:port/v0/channels`，`accounts.<uid>` 保存 `login`/`token`/`expires`（0600，不存明文口令）；登录成功时原子写入。`api_key` **仅在登录成功后**写入 `~/.qwen/knowhub/config.json`（0600，中止/失败的登录不落盘、不覆盖已存值）；**不打印**密码 / token / api_key。
- **`register`**：`{acc}` 建号并立即登录（`login:true`）；服务器 IP/端口导引、密码隐藏输入、api_key 读取含编译时内置 key、服务器地址/token 落盘规则均与 `login` 一致，成功后将新账号置为当前 active 账号，只打印 `注册成功：<账号名> -> <uid>`。
  - 服务端默认校验：账号仅字母/数字/`.`/`_`（不含 `-`、`:`，2–32 字符）、口令至少 6 位；不满足会回 `acc 失败: 422 policy violation`，重名回 `acc 失败: 409 duplicate credential`，要求补充验证回 `acc 失败: 300 ...`（均原样透传、失败零落盘）。
  - 可选 `--tag <标签>`（可重复，供 `fnd` 发现）；`defacs`（p2p 默认权限）仅函数 API `register()` 支持。
- **`delete-account`**：注销账号（缺省 active，`--uid` 可指定）——展示账号摘要与**不可逆**警告（删除服务端账号、其名下群与全部消息、所有订阅关系）→ **TTY 二次确认 `[y/N]`**（非 TTY 拒绝、无绕过）→ 隐藏输入口令重验（basic 登录并校验 uid 一致）→ 发 `{del what:"user", hard:true}` 自删 → 成功后清本地凭据与账号记录；失败（口令错 / `account_mismatch` / 服务端 `422 policy violation` 等）透传且本地零改动。服务器地址缺省取 `~/.qwen/knowhub/im.credentials.json` 的 `serverUrl`（也可用 `--ws-url` / `TINODE_WS_URL` 覆盖）。
- **`project-name`**：手动覆盖项目键，落盘到 `<workspace>/.qwen/knowhub/project-name.txt`（小写归一化；workspace 优先级 `--workspace` > env `KNOWHUB_WORKSPACE` > cwd）。项目键自动取 **git origin → `project-name.txt` → 工作区目录名**，**建库不要求本地有 git 仓库**（`no_project_key` 仅目录名退化才报）；覆盖后工具调用无需再传 `project`（显式 `project:` 仍可临时覆盖）。
- **建库与群名片（2026-12-25）**：`memory_create_lib` 的 `name` 可选——有 git 仓库时默认取仓库名（用户可改），并把 `{fn: 仓库名, remote: origin URL}` 写入群名片 `desc.public`（订阅者可见、仅 owner 可改）；无 git 且未给 `name` 报 `invalid_params`。`/knowhub:create` 对话框预填仓库名。建库还会给**公开库**（`visibility=public`）的群 topic 打类型 tag **`knowhub:lib`**（`{set what="tags"}`，服务端索引、可经 `fnd` 发现；`knowhub` 前缀为命名空间）——识别「属于记忆库」的标记；私有库不打。
- **发现公开知识库 `/knowhub:discover`（2026-12-25）**：`memory_discover_libs` 用 tag `knowhub:lib` 经 Tinode `fnd` 检索公开库（`{set fnd desc.public="knowhub:lib"}` → `{get fnd what="sub"}`，过滤 `acs.mode` 含 `J`），返回 `{libs:[{topic, name, remote?}]}`（`keyword` 按 name/remote 本地过滤）；只列候选，选中后走 `/knowhub:import`。
- **`logout`**：用户级操作（缺省 active 账号，`--uid` 可指定），删除本地 token 与账号记录，影响所有项目；**必须在 TTY 交互二次确认**（`确认登出？[y/N]`，非 TTY 直接拒绝、无绕过参数）；取消不做任何改动；运行中的会话重启后生效。
- 未登录 / 未配置时，MCP 工具与 skill 报错会提示运行 `node dist/login.js`；可先用 `/knowhub:login` 触发 `node dist/cli.js check` 自检，按结论配置服务器地址或登录（尚无账号可先用 `node dist/cli.js register`）；不在对话框收集凭据。

## statusLine 未读提示

```bash
node dist/cli.js statusline-install          # 写宿主 ui.statusLine 配置（需重启会话生效）
node dist/cli.js statusline-display <on|off> # 开/关本项目未读提示（下一 tick 生效）
```

- **`statusline-install`**：原子写 `~/.qwen/settings.json` 的 `ui.statusLine = { type: "command", command: "node <插件 dist 绝对路径>/statusline.js", refreshInterval: 3 }`，保留其它键；**改 command 配置需重启会话才可靠生效**；脚本内容更新随下一 tick 生效，插件目录搬家后需重跑。
- **`statusline-display on|off`**：写项目 `status.json` 的 `display` 标志；workspace 取 env `KNOWHUB_WORKSPACE`，否则 `process.cwd()`。
- 渲染脚本 `dist/statusline.js` 只读本地 `status.json`（`<cwd>/.qwen/knowhub/status.json`，或 env `KNOWHUB_STATUS_CACHE` 覆盖）——**不联网、不查库**；输出恒为可见文案、总行数 ≤2（状态缓存缺失/损坏/隐藏/有未读/无未读均有兜底文案）。

## 落盘数据

- 用户级（内置 IM 层）：`~/.qwen/knowhub/im.user.db`、`~/.qwen/knowhub/im.credentials.json`（0600；`serverUrl` 服务器地址 + `accounts.<uid>` 的 `login`/`token`/`expires` 同文件保存）
- 项目级（内置 IM 层）：`<项目>/.qwen/knowhub/im.project.db`
- knowhub 自有：`~/.qwen/knowhub/config.json`（api_key）、`~/.qwen/knowhub/projects/<uid>.json`（libs/bound/last_browse）、`<项目>/.qwen/knowhub/status.json`（未读状态 + `display` 标志 + 持久化 `drained` per-topic 已读 seq，重启恢复后屏蔽 backfill 重放）、`<项目>/.qwen/knowhub/project-name.txt`（手动覆盖的项目键，由 `project-name` CLI 写入；缺省回退 git origin / 工作区目录名）

## 开发

```bash
npm install --ignore-scripts
npm run build              # tsc + 注入编译时内置 API key → dist/server.js + dist/cli.js + dist/login.js + dist/check.js + dist/statusline.js
```

扩展清单 `qwen-extension.json`：`mcpServers.knowhub` 以 `node ${extensionPath}${/}dist${/}server.js` 启动，注入 `KNOWHUB_WORKSPACE = "${workspacePath}"`（MCP 子进程 cwd 是扩展目录，项目键不能靠 `process.cwd()` 推断；未注入回退 cwd）。

## 测试

```bash
npm run build && npm run test:smoke   # 11 个本地离线冒烟（不联网、不需要凭据）
node tests/e2e.mjs                    # 真实服务端 e2e（或 npm run test:e2e）；服务端不可达时打印 BLOCKED 并以非零码退出
node tests/register.e2e.mjs           # 真机注册用例（或 npm run test:e2e:register）；会在服务端留下 regtest* 测试账号
node tests/delete-account.e2e.mjs     # 真机注销用例（或 npm run test:e2e:delete-account）；成功时不遗留服务端账号
```

- `test:smoke` 聚合：`engine` / `state` / `codec` / `cli` / `login` / `register` / `delete-account` / `check` / `statusline` / `tools` / `skills`（共 224 项断言）。
- **编译时内置 API key**：`scripts/embed-builtin-api-key.mjs` 在 `tsc` 后把 `KNOWHUB_BUILTIN_API_KEY` 或 `KNOWHUB_API_KEY` 写入 `dist/builtin.js`；两者未设置时使用 Tinode 官方 demo 默认 key。内置 key 不写入用户 `config.json`，用户无需感知或输入；部署自有 key 可在构建时用环境变量覆盖。
- `tests/e2e.mjs` 需要可达的 Tinode 服务端（Spec §10 验收 1–10）；凭据只走 env（`TINODE_PASSWORD*` / `TINODE_TOKEN*`+`TINODE_UID*` / `TINODE_API_KEY_SALT` / `KNOWHUB_API_KEY` / `TINODE_WS_URL`）或只读复用本机既有凭据文件播种到隔离临时 HOME，不打印密钥、不碰真实 home/项目目录。**首跑已过（2026-12-24）：`node tests/e2e.mjs` 14/14 PASS**；服务端不可达时脚本打印 BLOCKED 并以非零码退出。
- 用例索引与逐项「结论 → 对应模块」见 `tests/README.md`。

## 许可证

knowhub 采用双许可证（AGPL-3.0 + Commercial License），可任选其一：

- **AGPL-3.0**：按 GNU Affero General Public License v3.0 使用、修改与分发；完整条款见 [`LICENSE`](LICENSE)。
- **商业许可证**：如需闭源分发、托管服务免 AGPL-3.0 开源义务或其他商业条款，联系 <wjy7717@126.com> 获取商业授权，详见 [`LICENSE-COMMERCIAL.md`](LICENSE-COMMERCIAL.md)。

## 目录结构

```
knowhub/
├── qwen-extension.json   # 扩展清单（mcpServers.knowhub，env KNOWHUB_WORKSPACE）
├── package.json / tsconfig.json
├── src/                  # TS 源码
│   ├── server.ts         # MCP stdio 入口（注册 14 个 memory_* 工具）
│   ├── tools.ts          # 14 个 memory_* 工具实现（zod 校验、binding、导出等）
│   ├── codec.ts          # 标题+正文+分类标签 编解码 + 首行解析器（拆 title/body/category、鉴别、过滤）
│   ├── state.ts          # 项目键归一化 + libs/bound/last_browse
│   ├── im/               # 精简 IM 层（直用 tinode-sdk）：tinode_client/config/registry/inbox/auth/app 等
│   ├── engine.ts         # 内置 IM 层接入（用户级/项目级根与 apiKey 注入）
│   ├── paths.ts          # 路径与 config.json（api_key）存取
│   ├── status.ts         # onMessage 未读状态生产（<项目>/.qwen/knowhub/status.json）
│   ├── statusline.ts     # statusLine 渲染入口（只读文件）
│   ├── check.ts          # 配置自检（api_key / im.credentials.json 的 serverUrl / 登录账号）与引导输出
│   ├── login.ts          # 纯 TS 登录导引入口（dist/login.js；IP+端口拼地址、401 询问注册）
│   └── cli.ts            # check / login / register / delete-account / logout / statusline-install / statusline-display / project-name
├── skills/
│   ├── manage/SKILL.md   # 写入/管理（disable-model-invocation；allowedTools = 14 个 mcp__knowhub__memory_* + ask_user_question + run_shell_command）
│   ├── recall/SKILL.md   # 自动召回（model-invocable；allowedTools 仅 agent；前台派 knowhub-recall subagent 执行只读召回）
│   └── ask/SKILL.md      # 入口路由（disable-model-invocation；无 allowedTools，只提示不代触发，地图覆盖 15 命令 + manage/recall）
├── agents/knowhub-recall.md  # 扩展 subagent（model: fast；tools 仅 mcp__knowhub__memory_browse 只读；background: false 前台）——recall 派它执行
├── commands/knowhub/     # 16 个斜杠命令（相对路径 knowhub/<名>.md → /knowhub:create|libs|discover|push|browse|read|update|delete|access|dissolve|kick|ban|share|import|login|delete-account；均 disable-model-invocation）
├── tests/                # 11 个本地冒烟 + setup/e2e/register.e2e/delete-account.e2e + mock WS helper + README 索引
└── dist/                 # 编译产物（随仓库提交）
```

> `allowedTools` 是 Qwen Code 的 **allow 授权**（放行工具调用），不是权限限制；「只读 / 不自动写」由 `disable-model-invocation` 与 skill prompt 公约约束。

---

内容由 AI 生成
