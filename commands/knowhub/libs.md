---
description: 列出当前项目知识库并切换当前绑定（memory_libs 分页 ≤4 选项 → memory_bind）
disable-model-invocation: true
---

# /knowhub:libs 列出知识库 / 切换绑定

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。

## 流程

1. 调用 `memory_libs({})`，得到 `{uid, project, libs[], bound}`。
2. 若 `libs` 为空：提示当前项目还没有知识库，可先用 `/knowhub:create` 新建或 `/knowhub:import` 导入，然后结束。
3. **分页对话框**（每屏选项总数 ≤4）：每页最多 2 个库条目 + 1 个翻页项（`下一页` 或 `上一页` 或 `回到第一页`）+ `取消`；库很少时逐项列出（条目 + `取消` ≤4）。
   - 调用 `ask_user_question`（header `知识库列表`，question 说明 `total` 与当前绑定 `bound`），每个库选项文字包含：标题、`visibility`（private/public）、是否「当前绑定」、`group_id` 与 `topic` 摘要。
4. 用户选中某个库：调用 `memory_bind({group_id: <所选 group_id>})`，回报已切换当前绑定（`bound`）。
5. 用户选翻页项：用 `ask_user_question` 展示对应页，回到第 3 步；选 `取消` 结束。

## 错误处理

- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- `no_project_key`：用 `ask_user_question` 向用户询问项目名，然后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（写入当前项目 `project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试原工具调用（无需再传 `project`）；临时一次性覆盖仍可显式传 `project: <项目名>`。
