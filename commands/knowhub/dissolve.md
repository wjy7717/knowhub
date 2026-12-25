---
description: 解散知识库（owner 专用，不可逆）：选库 → 对话框二次确认 → memory_dissolve_lib
disable-model-invocation: true
---

# /knowhub:dissolve 解散知识库

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。

## 流程

1. 调用 `memory_libs({})` 列出本项目库。若 `libs` 为空：提示当前项目没有知识库，结束。
2. **选库**（≤4 选项分页）：调用 `ask_user_question`（header `选择要解散的知识库`），每屏最多 2 个库 + 1 个翻页项 + `取消`；选项文字含标题、`visibility`、是否「当前绑定」、`group_id`/`topic` 摘要。
3. **对话框二次确认**：调用 `ask_user_question`（header `解散确认`），question 必须明示：`确认解散知识库「<title>」？此操作不可逆：将删除该群 topic、全部消息与全部成员订阅，并清除本地库登记与绑定；无法恢复。` 选项：`确认解散（不可逆）` / `取消`。
4. 只有用户确认后才调用 `memory_dissolve_lib({group_id: <所选 group_id>})`，回报 `ok`、`group_id`、`unbound`。
5. 提示：若该库原为当前绑定（`unbound: true`），已自动解绑，可再用 `/knowhub:create` 新建或 `/knowhub:libs` 绑定其他库。

## 错误处理

- 403 / 非 owner：说明只有 owner 能解散库（服务端会拒绝）。
- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- `no_project_key`：用 `ask_user_question` 向用户询问项目名，然后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（写入当前项目 `project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试原工具调用（无需再传 `project`）；临时一次性覆盖仍可显式传 `project: <项目名>`。
- 用户选 `取消`：不调用 `memory_dissolve_lib`，直接结束。
