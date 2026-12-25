---
description: 更新既有知识：memory_browse 查旧条 → 改字段 → 对话框预览一次 → memory_put 发一条新消息（无稳定键，旧条仍在）
disable-model-invocation: true
---

# /knowhub:update 更新知识

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。命令参数：`{{args}}`（可选的标题关键词，可能为空）。

## 流程

1. **查旧条**：若 `{{args}}` 或用户消息给出关键词，调用 `memory_browse({keyword: <关键词>})`（搜索模式）；否则调用 `memory_browse({offset, limit})` 浏览时间线（ts 降序）。
2. **选条目**（≤4 选项分页）：调用 `ask_user_question`（header `选择要更新的条目`），每屏最多 2 条条目 + 1 个翻页项 + `取消`（条目少时逐项列出）。选项文字含标题、`ts`。
3. **展开旧条**：展示 `category`/`title`/`body`/`ts` 全部字段。
4. **修改字段**：用 `ask_user_question` 请用户在自定义/Other 中输入要改成什么（选项可给 `改标题` / `改正文` / `改分类` / `取消` 等快捷项，最多 4 个）；AI 据此得到新字段。分类默认不变。
5. **预览一次**：调用 `ask_user_question` 展示新旧字段对比（分类/标题/正文），选项：`确认更新` / `继续修改（在 Other 输入）` / `取消`。只有用户确认后才写入。
6. **写入**：调用 `memory_put({category, title, body})`，回报 `category`、`title`、`seq`、`ts`。
7. 提示：无 latest-wins——本次写入是一条**新消息**，旧条目仍保留在群历史中（需要时可用 `/knowhub:delete` 软删或硬删旧条）。

## 错误处理

- `not_bound`：提示当前项目尚未绑定知识库，先 `/knowhub:create` 或 `/knowhub:libs`，然后结束。
- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- `no_project_key`：用 `ask_user_question` 向用户询问项目名，然后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（写入当前项目 `project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试原工具调用（无需再传 `project`）；临时一次性覆盖仍可显式传 `project: <项目名>`。
- 用户选 `取消`：不调用 `memory_put`，直接结束。
