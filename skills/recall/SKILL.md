---
name: recall
description: 自动召回 knowhub 知识库中的历史知识：模型判断当前任务需要项目历史知识、约定或经验时，前台派 recall subagent 执行只读检索，把相关条目注入当前上下文（不写库、不写宿主记忆）。
allowedTools:
  - agent
---

# knowhub 自动召回（只读路径，模型可自主调用）

本 skill 是 knowhub 的**读路径**：模型判断当前任务需要历史知识时，**派命名 subagent `knowhub-recall` 执行只读检索**，再把它返回的相关条目注入当前上下文作为回答依据——召回在主模型之外完成，只把精炼结果带回。与用户手动 `/knowhub:read` 共存。

## 自动召回公约

1. **触发＝模型自主判断**：当前任务需要历史知识、项目约定或过往经验时主动召回，不必等用户斜杠命令；不需要时不要打扰。
2. **派 subagent 执行**：调用 `agent` 工具，`subagent_type: "knowhub-recall"`、`run_in_background: false`（**前台**，等结果回来再继续回答），`description` 简短说明召回目的，`prompt` 写清当前任务/需要哪类历史知识（供它拆关键词与筛选相关性）。该 subagent 用快速模型（`model: fast`），`tools` 只读放行 `memory_browse`。
3. **拆关键词/搜索/筛选由 subagent 做**：subagent 负责拆 2–5 个关键词、按搜索模式（带 `keyword` 或日期范围）调 `memory_browse`、按分类过滤、判断相关性（无 TS 语义检索）。
4. **注入当前上下文**：把 subagent 返回的相关条目的标题、正文、分类直接写进当前回复并**直接说结论**——不要用括号加备注、路径、条目编号或出处说明（来源 knowhub 知识库确需注明时单独一句）；不向用户展示检索过程。
5. **只读不写**：绝不自动写知识库（不调用 `memory_put` 等写工具），也绝不自动写宿主记忆（`memory_export` 仍由用户手动触发）。只读由 subagent 的 `tools` allowlist（仅 `mcp__knowhub__memory_browse`）与本公约共同约束。
6. **按分类过滤**：需要时在主模型 `prompt` 里指明 `category`（`fact`/`skill`/`profile`）或日期范围，由 subagent 在 `memory_browse` 中应用；条目无过期/时效字段，不做时效判断。
7. **与手动 `/knowhub:read` 共存**：自动召回是补充，不替代用户主动读取；写入始终须用户斜杠命令 + 预览。

## 错误处理（subagent 回报后）

- subagent 回报 `not_logged_in` / `not_configured`：不要弹对话框；仅简短提示用户可运行 `node dist/cli.js login`，然后继续原任务（不阻断回答）。
- subagent 回报 `no_project_key` / `not_bound`：不要弹对话框；简短说明当前项目尚未绑定知识库（可用 `/knowhub:create` 或 `/knowhub:libs`），然后继续原任务。
- subagent 返回无相关条目：直接按无相关记忆继续回答，不要编造知识库内容。
