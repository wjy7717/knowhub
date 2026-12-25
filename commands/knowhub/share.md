---
description: 分享当前知识库：手输 uid（可多个）→ memory_share（仅 owner，整库全历史）
disable-model-invocation: true
---

# /knowhub:share 分享知识库

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。命令参数：`{{args}}`（可选的 uid 列表，逗号/空格分隔，可能为空）。

## 流程

1. 调用 `memory_libs({})` 确认当前绑定库（标题、`visibility`、`topic`）；无绑定 → 提示先 `/knowhub:create` 或 `/knowhub:libs`。
2. **取 uids**（只能手输 uid，不从联系人选）：若 `{{args}}` 或用户消息给出 uid，按逗号/空格拆分；否则用 `ask_user_question` 请用户在自定义/Other 中输入 uid（可多个，逗号分隔；选项只给 `取消`）。
3. **调用前提示**（可放在 `ask_user_question` 的 question 或回复文案中）：`分享 = 整库全历史对受邀者可见；仅 owner 能分享；撤销访问用 /knowhub:kick 或 /knowhub:ban，但已被拉走的历史收不回。` 若库为 `public`，补充：`公开库任何人凭 topic 都可入，插件拦不住。`
4. 调用 `memory_share({uids: [<uid>...]})`，回报 `invited` 与 `failed`；对 `failed` 逐项说明可能原因（uid 不存在、无权限等）。
5. 提示对方需凭 topic 用 `/knowhub:import` 导入后查询全库。

## 错误处理

- 403 / 非 owner：说明只有 owner 能邀请成员分享库。
- `not_bound`：提示当前项目尚未绑定知识库，先 `/knowhub:create` 或 `/knowhub:libs`，然后结束。
- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- `no_project_key`：用 `ask_user_question` 向用户询问项目名，然后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（写入当前项目 `project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试原工具调用（无需再传 `project`）；临时一次性覆盖仍可显式传 `project: <项目名>`。
- 用户选 `取消`：不调用 `memory_share`，直接结束。
