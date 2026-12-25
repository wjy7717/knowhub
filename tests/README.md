# knowhub 测试索引

统一测试目录：本地离线冒烟（`*.smoke.mjs`，不需要服务端/凭据）+ 真机端到端（`e2e.mjs` / `register.e2e.mjs` / `delete-account.e2e.mjs`，真实 Tinode）。
所有用例不把凭据/salt 写进仓库；真机凭据只从环境变量或本机既有凭据文件**只读**播种到隔离临时 HOME。
**首跑记录（2026-12-24）**：服务端恢复后 `node tests/e2e.mjs` → **14 passed, 0 failed**（A9-static / A1 / A2 / A3 / A3b / A4 / A6 / A7-unbootstrapped / A5 / A3b-forged+A9-status / A3c / A8 / A10 / R）；`npm run test:smoke` 7 套 165 断言全绿。
**方案 C 复跑记录（2026-12-24）**：knowhub 去除 `agent-tinode` 依赖、改用内置精简 IM 层直连 `tinode-sdk@0.25.5` 后，`npm run build` + `npm run test:smoke`（7 套 165 断言）+ 真机 `node tests/e2e.mjs` **14 passed, 0 failed** 全绿。
**注册功能记录（2026-12-24）**：新增 `register()` 函数 API + CLI `register` + `/knowhub:register` 后，`npm run build` + `npm run test:smoke` **8 套 184 断言**全绿；真机 `node tests/register.e2e.mjs` **REG1–REG4 passed**（建号/basic 重登同 uid/token 会话/重名 409 透传零落盘；服务端遗留 regtest* 账号）；既有 `node tests/e2e.mjs` 仍 **14 passed, 0 failed**。
**注销功能记录（2026-12-24）**：新增 `deleteAccount()` 函数 API + CLI `delete-account` + `/knowhub:delete-account` 后，`npm run build` + `npm run test:smoke` **9 套 200 断言**全绿；真机 `node tests/delete-account.e2e.mjs` **DEL1–DEL3 passed**（register 临时账号→`{del what:"user",hard:true}` 自删→本地凭据/账号行已清→该账号 basic 登录 401；成功不在服务端遗留账号）；既有 `node tests/e2e.mjs` 仍 **14 passed, 0 failed**。
**消息格式定稿（2026-12-25）**：改为「标题 + 正文 + 分类标签（`#事实/#技能/#画像`）」，`memory_put` 组装 markdown 字符串交 SDK `publish`（自动 `Drafty.parse`），接收端把 Drafty 还原字符串；语义简化为便签群（无 key/latest-wins/墓碑/过期；删除用 Tinode 原生软删/硬删）；`codec` 收窄为首行解析器。`npm run build` + `npm run test:smoke` **9 套 195 断言**全绿；`tests/e2e.mjs` 已按新契约更新但**未重跑**（需可达 Tinode 服务端，soft-delete 等真机行为待验证）。
**入口路由 ask（2026-12-25）**：新增 `skills/ask/SKILL.md`（仅用户斜杠调用 `/knowhub:ask` 的入口路由，`disable-model-invocation:true`、无 allowedTools，按情境指路 15 命令 + manage/recall + CLI，只提示不代触发、描述前读原文）；`skills.smoke` 25→28 组（+3：frontmatter / 纯路由性质 / 地图覆盖），`npm run test:smoke` **9 套 198 断言**全绿（消息格式 195 基础上 +3）；纯 markdown skill，无 TS/dist 改动，e2e 不受影响。

**recall 改 subagent（2026-12-25）**：新增扩展 subagent `agents/knowhub-recall.md`（`model: fast`、`tools` 仅 `mcp__knowhub__memory_browse` 只读、`background: false` 前台）；`skills/recall/SKILL.md` 改为**完全委派**（`allowedTools: [agent]`，前台派 `knowhub-recall` 并把相关条目注入当前上下文，不再 inline `memory_browse`）；`skills/ask` 读取分支路由到 recall（ask 仍纯路由、无 allowedTools）；`package.json` `files` 加 `agents`。`skills.smoke` 28→30 组（+2：recall subagent frontmatter / 正文；recall 断言改为派 subagent），`npm run test:smoke` **9 套 200 断言**全绿（纯 markdown/agents，无 TS/dist 改动，e2e 不受影响）。subagent 需重启会话/重新 link 后出现在 roster；subagent 内 `memory_browse` 项目绑定一致性待真机验证。

**建库去 git 约束 + 群名片（2026-12-25）**：`projectKey` 回落链加**工作区目录名**（不再抛 `no_project_key`，建库不要求本地 git 仓库）；新增 `readGitInfo`；`memory_create_lib.name` 改可选（有 git 默认仓库名），有 git 时把 `{fn, remote}` 写群名片 `desc.public`（`createGroup` 加可选 publicDesc、`setDesc` 合并 defacs+public）；`/knowhub:create` 库名预填仓库名。**类型标记采用 Tinode tags**（方案调整，不用 desc.public 字段）：**只给公开库**（visibility=public）的群 topic 打 `knowhub:lib`（`TinodeClient.setTags` → `{set what="tags"}`；`createGroup` 加可选 tags；服务端索引、可经 fnd 发现；私有库不打）。`state.smoke` 16→17、`tools.smoke` 49→50，`npm run test:smoke` **9 套 202 断言**全绿；e2e A6 无 origin 断言改目录名回落（**未重跑**，需服务端）。
**发现公开知识库（2026-12-25）**：新增 `memory_discover_libs`（工具 13→14）+ `/knowhub:discover`（命令 15→16）——用 tag `knowhub:lib` 经 Tinode `fnd` 检索公开库（`setFndQuery` + `getFndSubs` 捕获 `meta.sub`，过滤 `acs.mode` 含 `J`；`keyword` 本地过滤 name/remote）；只列候选、选中后 `/knowhub:import`。`tools.smoke` 50→51、`skills.smoke` 30→31，`npm run test:smoke` **9 套 204 断言**全绿（真机 fnd 检索未跑，需服务端）。
**服务器地址并入凭据文件 + 配置自检 + /knowhub:login（2026-12-25）**：服务器地址从 accounts.host_uri 移至用户级 `~/.qwen/knowhub/im.credentials.json`（顶层 `serverUrl`，与各账号 token 同文件 0600；旧库 accounts 自动迁移并保留旧地址）；新增 `src/check.ts` / CLI `check`，按自检结论输出「需要配置服务器 / 需要登录 / 配置正常」引导；`/knowhub:register` 命令改为 `/knowhub:login`（`node dist/cli.js register` CLI 仍可用于建号）。`npm run build` + `npm run test:smoke` **10 套 213 断言**全绿。
**登录纯 TS 导引程序（2026-12-25）**：新增 `src/login.ts`（`dist/login.js`，等价 `node dist/cli.js login`）；交互启动时提示按 `Ctrl+F` 把输入焦点切到当前 shell 并给出独立终端运行命令；若已配置 `serverUrl` 先询问是否修改，答否则沿用原地址跳到后续；修改或首次配置时交互询问服务器 IP、服务器端口默认 6060 并拼成 `ws://host:port/v0/channels`，随后用户名、密码；api_key 不向用户询问，按 `--api-key`/`KNOWHUB_API_KEY`/`config.json`/编译时内置 key 读取；basic 登录 401 时提示「账号不存在或密码错误」并询问是否注册（默认不注册，回车即否），答 `y` 调 `register()`，账号已存在 409 时提示核对密码；不注册或 409 后回到重新输入用户名/密码而不重新询问服务器配置。构建通过 `scripts/embed-builtin-api-key.mjs` 将构建环境 key 或官方 demo 默认 key 写入 `dist/builtin.js`，内置 key 不落用户 config.json。CLI `register` 复用同一服务器 IP/端口导引。新增 `tests/login.smoke.mjs`；`npm run build` + `npm run test:smoke` **11 套 224 断言**全绿。

## 本地冒烟（`npm run test:smoke`，无服务端）

| 用例 | 状态 | 关键结论 | 对应模块 |
|---|---|---|---|
| `engine.smoke.mjs` | ✅ 12 组 | HOME 隔离下 `knowhubHome`/`projectRoot` 解析；`saveApiKey` 原子写 0600、空值拒绝、损坏抛错；`saveServerUrl`/`loadServerUrl` 读写 `im.credentials.json`（serverUrl 与 token 同文件 0600）；无 config.json 时使用编译时内置 api_key，随后报 `not_logged_in`，缺服务器地址报 `not_configured` 且不落半份状态；`getEngine` 错误映射与缓存 | `src/paths.ts`、`src/engine.ts`、`src/im/config.ts` |
| `state.smoke.mjs` | ✅ 17 组 | 项目键归一化（ssh/http 同键、去 scheme/user/port/`.git`、小写；无 origin 回退 `project-name.txt`、再回退**工作区目录名**——建库不要求 git 仓库）；`readGitInfo`（有 origin 取仓库名+原始 remote / 无 origin 的 git 仓库取目录名 remote=null / 非 git null）；绑定状态多库/切换/幂等/损坏抛错/`not_bound`/`touchBrowse`；`addLib` 按 topic 去重且 `bound` 跟随新 `group_id` | `src/state.ts` |
| `codec.smoke.mjs` | ✅ 11 组 | 标题+正文+分类标签编码往返（首行标题、中间正文、末行 `#事实/#技能/#画像`）；分类标签缺失/非法/多个、空标题、空正文、标题 >80 一律 skip；分类/关键词（标题+正文）/日期过滤；ts 降序分页；skipped 计不合规；空输入 | `src/codec.ts` |
| `cli.smoke.mjs` | ✅ 33 组 | 登录参数与环境回落、密码隐藏输入无回显、无 config.json 时用编译时内置 api_key、只存 token、显式 `api_key` 仅登录成功后落盘（中止不覆盖已存值、内置 key 不落盘）；导引只输入服务器 IP、端口默认 6060 与用户名、不询问 API key，用户名留空中止不落盘；登出 `--logout` 必须 TTY 交互二次确认（非 TTY 拒绝、取消零改动、删凭据+账号行、不碰其它账号）；`statusline-install` 写 `ui.statusLine` 绝对路径；`statusline-display on/off` 写项目 status；`project-name` 落盘项目名（`--workspace`/env/独立进程） | `src/cli.ts` |
| `login.smoke.mjs` | ✅ 11 组 | 纯 TS 登录导引：`buildServerUrl` 拼 `ws://IP:port/v0/channels` 与非法 IP/端口校验；启动提示 `Ctrl+F` 切焦点与独立终端运行 `node dist/login.js`；导引填写服务器 IP/端口 `[6060]`/用户名/密码并落盘 `serverUrl`+token；无 config/env 时使用编译时内置 API key 登录成功且不写 config.json；已配置地址先询问是否修改，答否沿用并跳过 IP/端口，答 y 以旧值作默认重填；登录 401 询问注册（默认不注册），答 y 发 `{acc}` 建号成功；回车拒绝后重新询问用户名/密码、不重问服务器配置，用户名回车结束保留 401 错误且零落盘；重新输入正确用户名/密码登录成功；答 y 但注册 409 提示账号已存在并回到重新输入；非法端口不触网；独立入口 `node dist/login.js` 可运行 | `src/cli.ts`、`src/login.ts`、`tests/helpers/mock-tinode-ws.mjs` |
| `register.smoke.mjs` | ✅ 18 组 | 离线 mock WS 服务器（`tests/helpers/mock-tinode-ws.mjs`）：`register()` 自校验 `invalid_params` 不落盘不联网；成功时 `{acc}` 报文（`user=new` / `scheme=basic` / `login:true` / `secret=b64(login:password)`；未传 tags/defacs 不出现对应键；传时含 `tags`/`desc.defacs`）与落盘（`im.credentials.json` 0600 同文件含 `serverUrl` + token、accounts 置 active）；409/300/200 无 token 透传 `acc 失败: ...` 且零落盘；CLI `register`（env 非 TTY、`--tag` 可重复、TTY 隐藏口令不回显、失败不写 config/凭据/库、非 TTY 无口令 `invalid_input`、`--tag` 缺值 `invalid_params`） | `src/im/auth.ts`、`src/im/tinode_client.ts`、`src/cli.ts`、`tests/helpers/mock-tinode-ws.mjs` |
| `delete-account.smoke.mjs` | ✅ 15 组 | 离线 mock WS 服务器：`deleteAccount()` 自校验；成功路径 basic 登录后发 `{del what:"user", hard:true}`（不带 `topic`/`user`）并清本地凭据+accounts 行；uid 不符 `account_mismatch` 不发 `del` 且本地不变；服务端 422 `policy violation` 与口令错 401 透传且本地零改动；CLI `delete-account` 非 TTY 拒绝二次确认、TTY 确认取消零改动、TTY 确认+隐藏口令成功清理、`--uid` 空值、缺凭据报错不联网 | `src/im/auth.ts`、`src/cli.ts`、`tests/helpers/mock-tinode-ws.mjs` |
| `check.smoke.mjs` | ✅ 7 组 | 配置自检（HOME 隔离）：空配置/非法地址 → `configure_server` 引导运行 `node dist/login.js` 导引程序，API key 显示已内置；缺账号/凭据/凭据过期 → `login` 引导终端登录；全部正常 → `ready`；输出不泄露 api_key/token；CLI `check` 路由 | `src/check.ts`、`src/cli.ts` |
| `statusline.smoke.mjs` | ✅ 18 组 | status 缺失/损坏/`display=false`/`unread>0`/无未读各分支均输出可见文案；总行数 ≤2；`onMessage` 未读计数与 `drained` 排空一致；重启恢复（持久化 `drained`：重放 `seq<=N` 不计未读、`seq>N` 计 1）；跨进程 `display` 标志保留；statusline 脚本只读文件（不联网不查库） | `src/status.ts`、`src/statusline.ts`、`src/cli.ts` |
| `tools.smoke.mjs` | ✅ 51 组 | 14 个 `memory_*` 工具离线断言（stub engine）：`create_lib` 建群→订阅→登记并绑定（省略 visibility 默认 private；**name 可选**：有 git 默认仓库名+写群名片 `{fn,remote}`、无 git 省略 name 报 invalid_params；**公开库打类型 tag `knowhub:lib`、私有库不打**）；`memory_discover_libs`（调 `discoverLibs({tag:knowhub:lib, keyword})` 返回 `{libs}`）；未绑定/未登录报错指向入口；`put` 组装「标题/正文/末行分类标签」+ 标题≤80/正文非空校验 + 不拦敏感值；`browse` 全量分页、浏览模式 `new`/`last_browse`/排空、搜索模式不更新；跨克隆绑定失效自动修复（`sendGroupMessage not_found` / `getHistory 403` → `joinGroup+subscribe` 重试一次、按 topic 去重、失败附 `/knowhub:import` 指引）；无 git/无项目名回退目录名（不抛 `no_project_key`）→ CLI 覆盖后无需 `project` 参数；`delete` 默认软删（softDeleteMessages）/`hard=true` 硬删（deleteMessages，403 透传）；`set_access` 校验与 mode；`kick`/`ban`/`dissolve`；`export` 按标题命名/去重/跳过/拒 USER；MCP server `tools/list` 14 工具（put/browse/delete 入参名） | `src/tools.ts`、`src/server.ts` |
| `skills.smoke.mjs` | ✅ 31 组 | `skills/manage`（`disable-model-invocation:true`、allowedTools 14 工具+ask_user_question+run_shell_command、写入公约、`project-name` CLI 引导、login/delete-account 引导、discover 引导）；`skills/recall`（model-invocable、allowedTools 仅 `agent`、前台派 `knowhub-recall` subagent 执行只读召回）；`agents/knowhub-recall`（`model: fast`、`tools` 仅 `memory_browse`、`background: false`、只读召回正文）；`skills/ask`（入口路由：`disable-model-invocation:true`、无 allowedTools、只提示不代触发+描述前读原文、地图覆盖 16 命令+manage/recall）；`commands/knowhub/` 16 个 `/knowhub:<name>`（含 `/knowhub:discover` 发现公开库；onboarding 例外 `/knowhub:login`、`/knowhub:delete-account`：不引用 `memory_*` 工具、引导配置自检/终端运行对应 CLI）均 `disable-model-invocation:true` 并含预览/二次确认/分页等关键字；扩展清单合法 | `skills/`、`agents/`、`commands/`、`qwen-extension.json` |

## 真机端到端（`node tests/e2e.mjs` 或 `npm run test:e2e`）

| 项 | 结论 | 对应模块 |
|---|---|---|
| `tests/setup.mjs` | 只读播种隔离 HOME：api_key 来自 `TINODE_API_KEY_SALT`/`KNOWHUB_API_KEY`/既有 `config.json`；两账号（qwen、qwen2）token 来自 `TINODE_PASSWORD*` 现场 `login()` 或 `TINODE_TOKEN*`+`TINODE_UID*` 或既有 `credentials/<uid>.json`/`im.credentials.json`；写 `config.json`（`saveApiKey`）、`im.credentials.json`（`saveServerUrl` 写 serverUrl + `saveCredentials` 写 token，0600）、`im.user.db`（`addOrActivateAccount`，qwen 置 active）；**不打印任何密钥**、拒绝把真实 home 当目标；`seedConfigOnly` 供未引导用例；`setActiveAccount` 供切换身份 | `src/paths.ts`、`src/im/`（config/auth/registry） |
| `e2e.mjs` · A1/A4/A6/A7 | 显式建私有/公开库并自动绑定；多库列出/切换绑定、读写跟随绑定；项目键不同 scheme/克隆目录同键共享绑定状态、无 origin 落 `project-name`；**A6 第二克隆目录真实 `memory_put`/`memory_browse` 自动修复本地绑定失效（joinGroup+subscribe）且 libs 按 topic 去重、回到原克隆自动修复**；未引导身份报 `not_configured`/`not_logged_in` 且不建库/目录；切到 qwen2 只看到自己的库 | `src/tools.ts`（create_lib/bind/libs/put/browse）、`src/state.ts`、`src/engine.ts` |
| `e2e.mjs` · A2/A3/A3b/A3c | put 入库 + browse 关键词命中；浏览模式 `new`/`last_browse`、搜索模式不更新；追加条目各自可见（无 latest-wins）+ 分类过滤；原生软删（按 seq，仅自己隐藏）；无 D 硬删 403、owner 授 D（`JRWPD`）后第二账号硬删成功且双方/历史均不召回 | `src/tools.ts`（put/browse/delete/set_access）、`src/codec.ts`、`src/im/` `delMessages/ensurePermission` |
| `e2e.mjs` · A5 | 未受邀私有库 import 403；邀请后第二账号 import（joinGroup+subscribe）并首次 browse 拉到全库（与 qwen 全库条目 seq 一致、含追加条目、私有库不混入公库） | `src/tools.ts`（share/import/browse）、`src/im/` `joinGroup` |
| `e2e.mjs` · A9-status | qwen2 群消息触发 qwen 进程 `onMessage` → 写 `status.json`（unread/from/subject）→ 独立进程 `dist/statusline.js` 渲染 ≤2 行；`memory_browse` 命中并排空后 unread 归零、statusline 显「无未读」；静态核对 knowhub 依赖含 `tinode-sdk` 且无 `agent-tinode`、精简 IM 操作集、dist 无 `agent-tinode` 残留 | `src/status.ts`、`src/statusline.ts`、`src/tools.ts`、`src/im/` |
| `e2e.mjs` · A8 | `memory_export` 按 workspace 解析相对 `memory_root`，写 `<root>/project/<title>.md`：YAML frontmatter（name/description/type=project/category/keywords/usage_scenarios）+ 正文；同标题去重覆盖；`MEMORY` 标题跳过不写 `MEMORY.md`；`memory_root` 指向 `user` 拒绝且不创建目录 | `src/tools.ts`（memory_export） |
| `e2e.mjs` · A10 | 非 owner `memory_set_access`/`memory_dissolve_lib` → 403；`memory_kick` 移除成员（不封禁）后公开库可凭 topic 回群；`memory_ban` 后重订被拒「403 permission denied」、`unban` 后恢复入群；`memory_dissolve_lib` 解散绑定库：本地 libs 清除并解绑、`memory_browse` 报 `not_bound`、服务端 topic 不可再加入 | `src/tools.ts`（kick/ban/dissolve）、`src/im/` `removeFromGroup/setGroupAccess/deleteGroup` |
| `e2e.mjs` · R | 关闭进程内 IM 层后新进程（同临时 HOME + 同 workspace）重新登录并 `memory_browse` 从服务端恢复全量条目（含追加条目、已硬删内容不召回） | `src/tools.ts`（browse）、`src/im/` `getHistory/AgentApp.start` |
| `register.e2e.mjs` · REG1–REG4 | 真机注册链路：随机 `regtest*` 账号 `{acc}` 建号（凭据落盘、无明文口令）→ 另一用户根 basic 重登得同 uid → token 会话 `AgentApp.start()` 可用 → 同名重注册被拒 `acc 失败: 409 duplicate credential` 且零落盘；**副作用：服务端遗留 regtest* 账号（删除需 root）** | `src/im/auth.ts`（register/login）、`src/im/app.ts`（start） |
| `delete-account.e2e.mjs` · DEL1–DEL3 | 真机注销链路：register 随机 `delacct*` 临时账号 → `deleteAccount`（basic 口令重验 + uid 校验）发 `{del what:"user",hard:true}` 自删 → 本地凭据与 accounts 行已清 → 该账号 basic 登录失败（`login 失败: 401 authentication failed`）；**成功不在服务端遗留账号**；若服务端配置 `permanent_accounts` 拒删（422）则打印 BLOCKED | `src/im/auth.ts`（deleteAccount/login/logout） |

> **验收 2「新会话 `/读取技能 <提示词>` 生成摘要影响回答」** 依赖宿主 LLM 实跑；自动化侧覆盖为 `skills.smoke`（recall skill 仅放 `agent`、model-invocable；前台派 `knowhub-recall` subagent——`model: fast`/只读 `memory_browse`——召回；subagent 内召回与项目绑定一致性需真实会话验证）+ `e2e` A2 关键词检索命中完整条目（title/body/category），宿主侧回答摘要需人工/真实 LLM 会话验证。
> **验收 10「owner 解散经二次确认」** 的 TTY/预览确认在 `/knowhub:dissolve` 命令与 `skills/manage` 公约中（`skills.smoke` 校验），e2e 覆盖引擎侧不可逆清除。

## 运行方式

```bash
cd knowhub && npm run build && npm run test:smoke

# 真机 e2e（默认只读复用本机既有凭据与 ~/.qwen/agent-im/config.json 的 api_key；
# 也可显式提供 env：TINODE_PASSWORD/TINODE_PASSWORD3 或 TINODE_TOKEN+TINODE_UID / TINODE_TOKEN3+TINODE_UID3，
# 以及 TINODE_API_KEY_SALT / KNOWHUB_API_KEY、TINODE_WS_URL）
node tests/e2e.mjs
node tests/register.e2e.mjs
node tests/delete-account.e2e.mjs
# 或独立播种到指定隔离目录（不联网，不打印密钥；用 mktemp 建临时目录，勿指向真实 home）：
H=$(mktemp -d) && node tests/setup.mjs "$H"
```

- `e2e.mjs` 自行创建临时 HOME 与临时工作区（带 git remote origin），跑完清理并解散服务端测试群（除非已解散）；
  不触碰真实 `~/.qwen/knowhub` 与真实项目目录。
- qwen2 的每一步在独立子进程（同 MCP 进程模型：单进程单项目/单身份），qwen 在父进程持有 `onMessage`→status 状态生产。
- **播种路径保留旧名**：`tests/setup.mjs` 的 `sourceAgentImRoot` 默认取 `<sourceHome>/.qwen/agent-im`（复用既有 api_key/凭据），引擎 2026-12-24 改名 `agent-tinode` 后该路径与选项名**不变**。
- 真实服务端不可达时脚本打印 `BLOCKED e2e: 真实 Tinode 服务端不可达（<wsUrl>）：<具体错误>` 并以非零码退出，不伪造结果。
- 每个验收项输出 `PASS <id>`/`FAIL <id>`，末尾汇总并以非零码标记任一失败。

---

内容由 AI 生成
