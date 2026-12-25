---
description: 读取技能：按提示词拆关键词/日期 → memory_browse 搜索 → 模型摘要 → 注入上下文或 memory_export 写宿主 PROJECT 记忆
disable-model-invocation: true
---

# /knowhub:read 读取技能

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。命令参数：`{{args}}`（用户的读取提示词，可能为空）。

## 流程

1. **取提示词**：`{{args}}` 为空时，用 `ask_user_question` 请用户在自定义/Other 中输入想读取的内容（选项只给 `取消`）。
2. **AI 拆关键词 / 日期范围**：把提示词拆成 2–5 个关键词；有明确时间范围则给出 `date_from` / `date_to`（ISO 8601，如 `2026-12-01`）；需要时可加 `category`。
3. **搜索**：调用 `memory_browse({keyword, date_from?, date_to?, category?, offset?, limit?})`（搜索模式：带 keyword 或日期，不更新 `last_browse`）。多个关键词可分别调用后合并去重；命中较多时用 `offset`/`limit` 分页取全。
4. **模型生成摘要**：逐条判断相关性，只保留相关条目，输出摘要（类别/标题/正文）。若无命中：说明未找到相关知识，结束。
5. **选择出口**：调用 `ask_user_question`（header `读取出口`，question 显示命中的条目列表），选项：
   - `注入当前上下文`：把摘要与关键条目直接输出在当前回复中，作为回答依据；
   - `写入宿主 PROJECT 记忆（memory_export）`：调用 `memory_export({entries: [{category, title, body}...], memory_root})`，`memory_root` 取当前会话 auto-memory 上下文的 **PROJECT** 记忆根（**只写 PROJECT、不写 USER、不手改 `MEMORY.md`**，按标题去重覆盖同标题）；回报 `written` / `skipped`。
6. 本命令**只读**：不调用 `memory_put` / `memory_delete` 等写库工具。

## 错误处理

- `not_bound`：提示当前项目尚未绑定知识库，先 `/knowhub:create` 或 `/knowhub:libs`，然后结束。
- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- `no_project_key`：用 `ask_user_question` 向用户询问项目名，然后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（写入当前项目 `project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试原工具调用（无需再传 `project`）；临时一次性覆盖仍可显式传 `project: <项目名>`。
- 用户选 `取消`：不导出，直接结束。
