---
description: 推送一条知识：文本整理为标题+正文+分类 → 查重 → 对话框预览一次 → memory_put
disable-model-invocation: true
---

# /knowhub:push 推送知识

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。命令参数：`{{args}}`（知识原文，可能为空）。

## 流程

1. **取知识原文**：若 `{{args}}` 或用户消息里已有原文，直接采用；否则调用 `ask_user_question` 请用户在自定义/Other 中输入要入库的知识文本（选项只给 `取消`）。
2. **AI 整理为字段**（严格按契约）：
   - `category`：`fact`（事实）/ `skill`（技能/做法）/ `profile`（画像/偏好）三选一（决定末行分类标签 `#事实`/`#技能`/`#画像`）；
   - `title`：单行标题，≤80 字（供时间线与首行展示）；
   - `body`：正文，一条知识一个事实、自包含，可多行。
3. **查重**：先调 `memory_browse({keyword: <标题关键词>})`（必要时再用近义关键词查一次）检查近义条目。近义条目仅列出提醒，不自动合并。
4. **预览一次**：调用 `ask_user_question` 展示全部字段（分类/标题/正文）与目标库，选项：`确认写入` / `修改（在 Other 输入要改的内容）` / `取消`。
   - 若文本明显含敏感信息（口令/token/api_key/私钥/连接串凭据等），在预览中明确提醒用户：系统**不会拦截**，公开库尤甚，建议先脱敏；由用户决定是否继续。
   - 用户选「修改」：按修改重新整理后再次预览，直到确认或取消。
5. **确认后**调用 `memory_put({category, title, body})`，回报 `category`、`title`、`seq`、`ts`。
6. 提示：无 latest-wins——每次写入都是一条新消息；若用户想改已有条目，用 `/knowhub:update` 发新版本。

## 错误处理

- `not_bound`：提示当前项目尚未绑定知识库，先 `/knowhub:create` 建库或 `/knowhub:libs` 绑定，然后结束。
- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- `no_project_key`：用 `ask_user_question` 向用户询问项目名，然后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（写入当前项目 `project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试原工具调用（无需再传 `project`）；临时一次性覆盖仍可显式传 `project: <项目名>`。
- 用户选 `取消`：不调用 `memory_put`，直接结束。
