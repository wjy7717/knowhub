---
description: 浏览当前绑定库时间线（memory_browse 无关键词，ts 降序标新，≤4 选项分页）→ 选中条目二级菜单「读取/返回」→ 出口（注入上下文 / memory_export）
disable-model-invocation: true
---

# /knowhub:browse 浏览知识库时间线

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。

## 流程

1. 调用 `memory_browse({offset, limit})`（**不带 keyword/日期**＝浏览模式：ts 降序时间线，`entries[].new` 标「新」，返回 `total`、`new_count`；工具内部会更新本地 `last_browse` 并排空未读）。首次可 `limit: 50` 取回后本地分页；需要更多时按 `offset` 再取。
2. 若 `total === 0`：提示库里还没有知识，可用 `/knowhub:push` 推送第一条，然后结束。
3. **时间线对话框**（每屏选项总数 ≤4）：调用 `ask_user_question`（header `知识时间线`，question 展示 `total` 与 `new_count`），每屏最多 2 条条目 + 1 个翻页项（`下一页`/`上一页`/`回到第一页`）+ `取消`；条目很少时逐项列出（条目 + `取消` ≤4）。每个条目选项文字 = `new` 时前缀「新」+ 标题（`entry.title`）+ `ts`（可附类别）。
4. 用户选中某条 → **二级菜单**（第一次 `ask_user_question`，header `知识操作`，question 显示选中条目标题），选项：`读取` / `返回`。
   - 选 `返回`：回到第 3 步的时间线（重新展示当前页）。
   - 选 `读取`：**展开完整条目**——类别、标题、正文、发送时间 `ts`；然后弹**出口**（第二次 `ask_user_question`，header `读取出口`），选项：
     - `注入当前上下文`：把完整条目内容直接输出在当前回复中，作为后续回答依据；
     - `导出到 PROJECT 记忆（memory_export）`：调用 `memory_export({entries: [{category, title, body}], memory_root})`。`memory_root` 取当前会话 auto-memory 上下文给出的 **PROJECT** 记忆根路径（**不要**用 USER 根、不写 USER、不手改 `MEMORY.md`）；回报 `written` / `skipped`。
5. 选 `取消` 结束。浏览返回后 `last_browse` 与未读排空已由 `memory_browse` 处理，无需额外调用。

## 错误处理

- `not_bound`：提示当前项目尚未绑定知识库，先 `/knowhub:create` 或 `/knowhub:libs`，然后结束。
- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- `no_project_key`：用 `ask_user_question` 向用户询问项目名，然后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（写入当前项目 `project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试原工具调用（无需再传 `project`）；临时一次性覆盖仍可显式传 `project: <项目名>`。
