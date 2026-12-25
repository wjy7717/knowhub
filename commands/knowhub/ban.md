---
description: 封禁/解除封禁成员（mode=N 持久禁入；unban=true 解除）：选成员 → 选操作 → memory_ban
disable-model-invocation: true
---

# /knowhub:ban 封禁 / 解除封禁成员

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。命令参数：`{{args}}`（可选的成员 uid，可能为空）。

## 流程

1. 调用 `memory_libs({})` 确认当前绑定库（标题、`visibility`）；无绑定 → 提示先 `/knowhub:create` 或 `/knowhub:libs`。
2. **取 uid**：若 `{{args}}` 或用户消息给出 uid，直接采用；否则用 `ask_user_question` 请用户在自定义/Other 中输入目标成员 uid（没有成员列表工具，手输；说明 owner 不能被封禁；选项可只给 `取消`）。
3. **选操作**：调用 `ask_user_question`（header `封禁操作`，question 说明将作用于当前绑定库），选项：
   - `封禁（mode=N，持久：被 ban 者重新订阅会被拒「user is banned」）`
   - `解除封禁（unban=true，改回 JRW 恢复）`
   - `取消`
4. 调用 `memory_ban({uid: <uid>, unban: <封禁 false / 解除 true>})`，回报 `ok`、`uid`、`banned`。
5. 提示：封禁与移出（`/knowhub:kick`）是两个独立功能——只封禁不会移除其现有成员资格，需要两者都做时先 `/knowhub:kick` 再 `/knowhub:ban`。

## 错误处理

- owner 不能被 ban / 403：说明服务端拒绝封禁 owner，或需要 A 权限（owner/管理员）。
- `not_bound`：提示当前项目尚未绑定知识库，先 `/knowhub:create` 或 `/knowhub:libs`，然后结束。
- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- `no_project_key`：用 `ask_user_question` 向用户询问项目名，然后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（写入当前项目 `project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试原工具调用（无需再传 `project`）；临时一次性覆盖仍可显式传 `project: <项目名>`。
- 用户选 `取消`：不调用 `memory_ban`，直接结束。
