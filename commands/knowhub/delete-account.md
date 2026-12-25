---
description: 注销当前 knowhub 账号（删除服务端账号及其群/消息，不可逆）→ 引导用户在终端运行 delete-account CLI
disable-model-invocation: true
---

# /knowhub:delete-account 注销账号

只做引导：**不要用对话框收集口令或 api_key**（敏感值只在终端隐藏输入）；不要用 `run_shell_command` 代跑需口令的命令。命令参数：`{{args}}`（可能为空）。

## 流程

1. **先强调不可逆**：明确告知用户该操作将删除**服务端账号、其名下群与全部消息、所有订阅关系**，且本地凭据与账号记录一并删除，**无法恢复**。用户明确确认继续后再往下。
2. **确认目标**（可用 `ask_user_question`，每屏 ≤4 选项）：缺省注销当前 active 账号；如需指定本机其他账号用 `--uid <uid>`。不要询问口令。
3. **提示用户在终端运行**（只给命令，由用户在终端完成 TTY 二次确认与隐藏口令输入）：
   `node dist/cli.js delete-account`（或 `node dist/cli.js delete-account --uid <uid>`）。
   CLI 会展示账号摘要与不可逆警告、要求输入 `[y/N]` 确认、再隐藏输入口令重验；非 TTY 会直接拒绝。
4. 成功后终端输出 `已注销账号：<账号名> -> <uid>`；如需重新使用，可 `/knowhub:register` 或用终端 `node dist/cli.js login`。

## 错误处理

- 用户取消，或在终端确认时答 `n`：不做任何改动。
- `login 失败` / 401：口令不匹配，未删除任何数据；让用户核对后重试。
- `account_mismatch`：口令对应的账号与目标 uid 不符，未删除任何数据；提示核对目标账号。
- `del user 失败: 422 policy violation`：服务端禁止自助删号（`permanent_accounts` 策略），需服务端管理员处理。
- 连接超时 / 不可达：检查服务器地址与网络后重试。
