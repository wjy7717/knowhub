---
description: 删除消息：选条目 → 二次确认（软删/硬删）→ memory_delete({seq, hard?})（默认 Tinode 原生软删，hard=true 硬删需 D）
disable-model-invocation: true
---

# /knowhub:delete 删除知识

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。命令参数：`{{args}}`（可选的标题关键词，可能为空）。

## 流程

1. **查条目**：若 `{{args}}` 或用户消息给出关键词，调用 `memory_browse({keyword: <关键词>})`；否则调用 `memory_browse({offset, limit})` 浏览时间线。
2. **选条目**（≤4 选项分页）：调用 `ask_user_question`（header `选择要删除的条目`），每屏最多 2 条条目 + 1 个翻页项 + `取消`；选项文字含标题、`ts`、类别。条目带 `seq`（删除入参）。
3. **选择删除方式**（二次确认第一重）：调用 `ask_user_question`（header `删除方式`，question 明示两种删除的后果），选项：
   - `软删（默认，仅自己隐藏）`：Tinode 原生软删（`hard=false`，需 R）；只对你自己隐藏，其他成员仍可见；
   - `硬删（hard=true，需 D 权限）`：Tinode 原生硬删，对所有人清空内容留桩、seq 保留，**不可恢复**；需 D 权限，可删任何人的消息；
   - `取消`。
4. **二次确认**（第二重）：再调用 `ask_user_question`（header `确认删除`）：
   - 软删文案：`确认软删这条消息（seq=<seq>）？仅对自己隐藏，其他成员仍可见。`（选项 `确认软删` / `取消`）；
   - 硬删文案：`确认硬删这条消息（seq=<seq>）？对所有人清空内容、不可恢复，需要 D 权限。`（选项 `确认硬删` / `取消`）。
5. 只有确认后才调用 `memory_delete({seq: <entry.seq>, hard: <硬删 true / 软删 false>})`，回报结果：返回 `seq`、`deleted`（被删 seq 列表）、`hard`。
6. 提示：无稳定键与 latest-wins——更新条目是发新消息，旧条保留；如需让旧条不再出现，用本命令软删/硬删。

## 错误处理

- 硬删无 D 权限（403 透传）：提示用户联系 owner 在 `/knowhub:access` 授予 D 权限（如 `mode=JRWPD`）后再试。
- `not_bound`：提示当前项目尚未绑定知识库，先 `/knowhub:create` 或 `/knowhub:libs`，然后结束。
- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- `no_project_key`：用 `ask_user_question` 向用户询问项目名，然后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（写入当前项目 `project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试原工具调用（无需再传 `project`）；临时一次性覆盖仍可显式传 `project: <项目名>`。
- 用户选 `取消`：不调用 `memory_delete`，直接结束。
