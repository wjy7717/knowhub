---
description: 凭群 topic 导入知识库：给 topic → 选是否绑定 → memory_import（joinGroup + subscribe + 登记本地）
disable-model-invocation: true
---

# /knowhub:import 导入知识库

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。命令参数：`{{args}}`（可选的群 topic，`grp` 开头，可能为空）。

## 流程

1. **取 topic**：若 `{{args}}` 或用户消息里有 `grp` 开头的 topic，直接采用；否则用 `ask_user_question` 请用户在自定义/Other 中输入 topic（选项只给 `取消`）。说明：必须已被该库 owner 邀请（`memory_share`），否则服务端会拒绝入群；topic 须为 `grp` 开头。
2. **可选标题**：若用户消息里给了库标题可带上 `title`；否则省略（使用服务端标题）。
3. **选是否绑定**：调用 `ask_user_question`（header `绑定选择`，question `导入后是否设为当前项目的当前绑定库？`），选项：
   - `导入并绑定为当前库`
   - `仅导入不绑定`
   - `取消`
4. 调用 `memory_import({topic, bind: <绑定 true / 不绑定 false>, title?})`，回报 `group_id`、`topic`、`bound`。
5. 提示：导入会自动 `joinGroup` + `subscribe` 并登记到本项目 libs；若未绑定，可用 `/knowhub:libs`（`memory_libs`）查看并切换绑定；之后即可用 `/knowhub:browse` 或 `/knowhub:read` 查全库历史。

## 错误处理

- 入群被拒（403 / 未受邀 / 不存在）：说明需先由该库 owner 用 `/knowhub:share` 邀请，再凭 topic 导入；topic 须为 `grp` 开头。
- `no_project_key`：用 `ask_user_question` 向用户询问项目名，然后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（写入当前项目 `project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试原工具调用（无需再传 `project`）；临时一次性覆盖仍可显式传 `project: <项目名>`。
- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- 用户选 `取消`：不调用 `memory_import`，直接结束。
