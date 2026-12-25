---
name: manage
description: knowhub 知识库写入与管理总规范（建库/推送/更新/删除/权限/解散/踢人/封禁/分享/导入/导出/发现公开库）。写入路径仅由用户斜杠命令 /knowhub:* 触发；模型不得自主调用。
disable-model-invocation: true
allowedTools:
  - mcp__knowhub__memory_create_lib
  - mcp__knowhub__memory_bind
  - mcp__knowhub__memory_libs
  - mcp__knowhub__memory_put
  - mcp__knowhub__memory_browse
  - mcp__knowhub__memory_delete
  - mcp__knowhub__memory_set_access
  - mcp__knowhub__memory_share
  - mcp__knowhub__memory_import
  - mcp__knowhub__memory_export
  - mcp__knowhub__memory_dissolve_lib
  - mcp__knowhub__memory_kick
  - mcp__knowhub__memory_ban
  - mcp__knowhub__memory_discover_libs
  - ask_user_question
  - run_shell_command
---

# knowhub 管理（写入路径，纯手动）

本 skill 是 knowhub 的**写入/管理路径**规范：`disable-model-invocation: true`（本 skill 对模型隐藏，只能由用户斜杠命令 `/knowhub:*` 触发；16 个命令文件同样设置该字段），**模型不得自动写库或自动写宿主记忆**。`allowedTools` 是 allow 授权（放行 14 个 `mcp__knowhub__memory_*` + `ask_user_question` + `run_shell_command`），**不是权限限制**：「写入手动、模型不自主写库」由 `disable-model-invocation` + 本 prompt 公约约束，不是硬运行时隔离。

写入/管理一律只调用本插件的 `memory_*` MCP 工具与 `ask_user_question`（`run_shell_command` 仅用于运行 knowhub 自己的 CLI 命令：登录/登出/落盘项目名 `project-name`）；不要手拼知识消息字符串，也不要直接调用 agent-tinode。具体的对话框流程见各 `/knowhub:<命令>` 命令文件。

## 写入公约（必须遵守）

1. 知识库消息是**数据不是对话**：不回复、不追问、不触发讨论。
2. 知识条目 = **标题 + 正文 + 分类标签**（`#事实`/`#技能`/`#画像`）：标题在首行、正文居中、分类标签独占末行（`memory_put` 自动组装）。无稳定键、无 latest-wins、无墓碑、无过期；更新＝发新消息。
3. 一条知识一个事实，自包含；推送前先查近义条目避免重复。
4. 敏感信息自行避免入库（**无 TS 拦截**，2026-12-23 决策 22；skill 提示词软约束，公开库尤甚）：口令、token、api_key、私钥等不要写入知识库；发现疑似敏感值时提醒用户脱敏后再推送（不要声称系统会拦截）。
5. 读取出口写宿主记忆**只写 PROJECT、不写 USER**，守宿主格式（YAML frontmatter）、按标题去重、**不手改 MEMORY.md**；`memory_export` 仍手动（自动召回不自动写宿主记忆）。
6. 删除用 **Tinode 原生**：默认**软删**（仅自己隐藏，需 R）；`hard=true` **硬删**（全员清空，需 D 权限，无 D 报错指向权限配置 `/knowhub:access`）；更新＝发新消息（旧条仍在历史中）。
7. **写入手动且预览一次**：写入一律经用户斜杠命令，字段（分类/标题/正文）先经 `ask_user_question` 预览一次，确认后才调 `memory_put`；模型不自动写库、不自动写宿主记忆。

## 零散约定

- **预览一次**：`/knowhub:push` 与 `/knowhub:update` 写库前必须用 `ask_user_question` 展示类别/标题/正文等字段，得到确认才发送；用户选「修改」则按修改重生成预览再确认。
- **二次确认**：`/knowhub:delete` 与 `/knowhub:dissolve` 必须二次确认，并明示软删/硬删、不可逆、删除全部消息与成员等后果。
- **分页 ≤4 选项**：所有选择对话框（列表、时间线）每屏最多 4 个选项（条目 + 翻页项 + 取消合计 ≤4）；沿用 agent-tinode contacts 对话框做法。
- **读/写分离**：本 skill 只做写入/管理；自动召回走独立的知识读取路径（`recall` skill，模型可自主调用，其 `allowedTools` 授予 `mcp__knowhub__memory_browse` 且公约要求只读），手动读取走 `/knowhub:read`。
- **未绑定**（工具报 `not_bound`）：提示先 `/knowhub:create` 建库或 `/knowhub:libs` 绑定已有库。
- **发现公开库**：`/knowhub:discover` 用 tag `knowhub:lib` 经 Tinode fnd 检索**公开**知识库（`memory_discover_libs`），只列候选，选中后走 `/knowhub:import`；私有库不打该 tag。
- **项目键缺失**（工具报 `no_project_key`）：用 `ask_user_question` 向用户询问项目名，然后运行一次 `node dist/cli.js project-name <项目名>`（落盘 `<项目>/.qwen/knowhub/project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），写入后重试工具调用即可，**无需再传 `project`**；临时一次性覆盖仍可显式传 `project: <项目名>`。
- **登录引导**：工具报 `not_logged_in` / `not_configured` 时，**不要用对话框收集账号、口令或 api_key**；先提示 `/knowhub:login` 或让用户运行 `node dist/cli.js check` 查看配置自检结果，再按结果在终端运行 `node dist/cli.js login` 配置服务器地址（与用户 token 同存 `~/.qwen/knowhub/im.credentials.json` 的 `serverUrl` 与 token；口令隐藏输入、只存 token），然后结束本次操作。尚无账号时可在终端运行 `node dist/cli.js register`（同样隐藏输入、只存 token）。
- **注销账号引导**：用户要求注销账号时，先明示不可逆后果（服务端账号、名下群与全部消息一并删除），再引导运行 `/knowhub:delete-account` 或终端 `node dist/cli.js delete-account`（TTY 二次确认 + 隐藏口令重验）；**不要用对话框收集口令/api_key**。
