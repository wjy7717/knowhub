---
description: 移出群成员（需 A 权限；不封禁）：选成员 → memory_kick；公开库提示被移出者仍可凭 topic 回群
disable-model-invocation: true
---

# /knowhub:kick 移出成员

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。命令参数：`{{args}}`（可选的成员 uid，可能为空）。

## 流程

1. 调用 `memory_libs({})` 确认当前绑定库（标题、`visibility`、`topic`，用于提示）；无绑定 → 提示先 `/knowhub:create` 或 `/knowhub:libs`。
2. **选成员**：若 `{{args}}` 或用户消息给出 uid，直接采用；否则用 `ask_user_question` 请用户在自定义/Other 中输入要移出的成员 uid（没有成员列表工具，手输；question 说明不能移除 owner/自己）。选项可只给 `取消`。
3. 调用 `memory_kick({uid: <uid>})`，回报 `ok`、`uid`。
4. **提示**：移出**不封禁**——若当前库是公开库（`visibility=public`），被移出者仍可凭 topic 自助回群；要持久挡住请用 `/knowhub:ban` 封禁（`mode=N`）。任何库中，被移出后想恢复访问都需要重新邀请。
5. 提示：如需移出后禁止再入，连用 `/knowhub:ban`。

## 错误处理

- `invalid_params`（不能移除 owner/自己）：说明服务端拒绝移除 owner 或自己，改选其他成员。
- 403 / 无 A 权限：说明需要 owner/管理员权限（A）。
- `not_bound`：提示当前项目尚未绑定知识库，先 `/knowhub:create` 或 `/knowhub:libs`，然后结束。
- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- `no_project_key`：用 `ask_user_question` 向用户询问项目名，然后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（写入当前项目 `project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试原工具调用（无需再传 `project`）；临时一次性覆盖仍可显式传 `project: <项目名>`。
- 用户选 `取消`：不调用 `memory_kick`，直接结束。
