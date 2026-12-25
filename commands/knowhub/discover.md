---
description: 发现公开知识库：用 knowhub:lib tag 经 Tinode fnd 检索公开知识库 → 列候选 → 选中后引导 /knowhub:import 加入
disable-model-invocation: true
---

# /knowhub:discover 发现公开知识库

只调用本插件 `memory_*` MCP 工具与 `ask_user_question`；不要手拼知识消息，也不要直接调用 agent-tinode。命令参数：`{{args}}`（可选关键词，用于按 name/remote 过滤）。

## 流程

1. **取关键词（可选）**：`{{args}}` 或用户消息里给了关键词就用；没有可不传。
2. **检索**：调用 `memory_discover_libs({keyword?})`（用 tag `knowhub:lib` 经 Tinode fnd 检索**公开**知识库，返回 `{libs:[{topic, name, remote?}]}`）。
3. **无结果**：说明当前服务端未发现公开知识库（可能还没有人建公开库，或关键词不匹配），结束。
4. **列候选**：用 `ask_user_question` 展示候选（`name` + `topic` 摘要；超过 4 个按 ≤4 选项分页），选中一个进入第 5 步；`取消` 结束。
5. **导入**：选中后调用 `memory_import({ topic })`（或提示用户运行 `/knowhub:import <topic>`）加入该公开库；本命令只做「发现」，不自动绑定。
6. 回报结果（发现的候选、选中 topic）。

## 错误处理

- `not_logged_in` / `not_configured`：不要用对话框收集账号、口令或 api_key；提示用户在终端运行 `node dist/cli.js login`，然后结束。
- 检索失败（fnd 超时/服务端不支持）：说明未取得结果，可稍后重试；不要伪造候选。
- 项目键自动取 git origin → `project-name.txt` → 工作区目录名，**一般不再报 `no_project_key`**；`node dist/cli.js project-name` 可手动覆盖。
- 用户选 `取消`：不做任何调用，直接结束。
