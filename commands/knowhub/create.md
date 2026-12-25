---
description: 新建 knowhub 知识库（库名默认取 git 仓库名、可改；选公开/私人）→ memory_create_lib（有 git 时写群名片 desc.public），自动绑定当前项目
disable-model-invocation: true
---

# /knowhub:create 新建知识库

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。命令参数：`{{args}}`（可能为空）。

## 流程

1. **取库名**：若 `{{args}}` 或用户消息里已给出库名，直接采用；否则**有 git 仓库时默认取仓库名**（`run_shell_command` 跑 `git config --get remote.origin.url` 取末段去 `.git`；无 origin 取工作区目录名），用 `ask_user_question`（header `库名`）把默认名作推荐选项供确认/修改（选项 ≤4：`<仓库名>（推荐）`、`取消`，改名走自定义/Other）；无 git 仓库时问名（选项只给 `取消`，输入走自定义/Other）。建库**不要求**本地有 git 仓库。
2. **选可见性**：调用 `ask_user_question`（header `库权限`，question `选择新知识库的可见性：`），选项（≤4）：
   - `private（私人，默认）：仅受邀成员可入群`
   - `public（公开）：任何人凭 topic 可无审批自助入群`
   - `取消`
3. 用户确认后调用 `memory_create_lib({name: <库名>, visibility: 'private'|'public'})`；`name` 可省略（工具在有 git 仓库时默认取仓库名），有 git 时工具会把 `{fn: 仓库名, remote: origin URL}` 写入**群名片** `desc.public`；建库会给群打类型 tag **`knowhub:lib`**（可经 fnd 发现）。
4. 回报结果（`group_id`、`topic`、`visibility`）并明确提示：
   - 该库已**自动绑定为当前项目的当前库**，之后的写入/读取默认作用于它；
   - 该群已打类型标记 tag `knowhub:lib`（Tinode tags，服务端索引、可经 fnd 发现属于记忆库）；
   - 若为 `public`：明示「公开库任何人拿到 topic 都可无审批自助入群，不要放入敏感信息」；
   - 若为 `private`：提示可用 `/knowhub:share` 邀请成员。

## 错误处理

- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`（口令隐藏输入、只存 token），然后结束。
- 项目键自动取 git origin → `project-name.txt` → 工作区目录名，**一般不再报 `no_project_key`**（仅目录名退化才报）；若报或想自定义项目名：用 `ask_user_question` 问名后在终端运行一次 `node dist/cli.js project-name <项目名>` 落盘（workspace 取 `KNOWHUB_WORKSPACE` 否则 cwd），随后重试（无需再传 `project`）；临时覆盖仍可显式传 `project: <项目名>`。
- 用户选 `取消`：不做任何调用，直接结束。
