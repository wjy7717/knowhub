---
description: 权限配置（owner）：选成员授权限（授/收 D 或完整 mode）或改群默认 defacs → memory_set_access
disable-model-invocation: true
---

# /knowhub:access 权限配置（owner 专用）

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。命令参数：`{{args}}`（可选，可能为空）。

## 流程

1. 调用 `memory_libs({})` 确认当前项目与当前绑定库（标题、`visibility`）；无绑定 → 提示先 `/knowhub:create` 或 `/knowhub:libs`。本命令仅 **owner** 可用（非 owner 会被服务端 403 拒绝）。
2. 调用 `ask_user_question`（header `权限配置`，question 说明作用于当前绑定库），选项（≤4，含取消）：
   - `改成员权限（授/收 D 或自定义 mode）`
   - `改群默认权限 defacs`
   - `取消`
3. **改成员权限**：先调用 `ask_user_question`（header `成员权限操作`，question 说明只改该成员 given、不影响其他成员），选项（≤4，含取消）：
   - `授予成员 D 权限（mode=JRWPD）`
   - `收回成员 D 权限（mode=JRW）`
   - `自定义成员 mode`
   - `取消`
   然后：
   - 用 `ask_user_question` 请用户在自定义/Other 中输入目标成员 uid（没有成员列表工具，手输；选项可只给 `取消`）。
   - 授予/收回 D 直接用 `mode='JRWPD'` / `mode='JRW'`；「自定义成员 mode」用 `ask_user_question` 收集 mode 字符串（示例：`JRWPD` 含 D；`N` 即封禁——封禁请优先用 `/knowhub:ban`）。
   - 说明：`mode` 只改成员 given；成员 `want` 缺该位时 engine 会自动自请求 `want=given`（授权即生效）。
   - 调用 `memory_set_access({uid, mode})`，回报 `topic`、`changed`。
4. **改群默认 defacs**：调用 `ask_user_question`（header `群默认权限`，question 明示「影响将来入群者，不改现有成员」），选项（≤4，含取消）：
   - `私人默认：auth=RW, anon=N（未受邀不可自助入群）`
   - `公开默认：auth=JRWPS, anon=N（任何人凭 topic 可入）`
   - `自定义 defacs（在 Other 输入 auth,anon）`
   - `取消`
   然后调用 `memory_set_access({defacs: {auth, anon}})`，回报 `topic`、`changed`。
5. 提示：封禁/解除封禁请用 `/knowhub:ban`（内部 `mode=N` / 改回 `JRW`）。

## 错误处理

- 403 / 非 owner：说明只有 owner 能配置成员权限与群默认权限。
- `not_bound`：提示当前项目尚未绑定知识库，先 `/knowhub:create` 或 `/knowhub:libs`，然后结束。
- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- `no_project_key`：用 `ask_user_question` 向用户询问项目名，然后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（写入当前项目 `project-name.txt`；workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试原工具调用（无需再传 `project`）；临时一次性覆盖仍可显式传 `project: <项目名>`。
- 用户选 `取消`：不调用 `memory_set_access`，直接结束。
