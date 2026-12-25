---
description: 注册新的 knowhub 账号（{acc} 建号并立即登录）→ 引导用户在终端运行 register CLI
disable-model-invocation: true
---

# /knowhub:register 注册账号

只做引导：**不要用对话框收集口令或 api_key**（敏感值只在终端隐藏输入）；不要用 `run_shell_command` 代跑需口令的命令。命令参数：`{{args}}`（可能为空）。

## 流程

1. **确认是否真的需要注册**：若已有可用账号（用户可正常使用 `/knowhub:*`），提示无需重复注册并结束。
2. **取非敏感参数**（可由 `{{args}}` 或用户消息给出；缺省时用 `ask_user_question`，每屏 ≤4 选项）：
   - 服务器地址（形如 `ws://host:port/v0/channels`）：`~/.qwen/knowhub/config.json`/env 已有 `api_key` 时通常不需要再问；
   - 账号名：仅字母/数字/`.`/`_`（不能含 `-`、`:`），长度 2–32；
   - 可选标签（供 `fnd` 发现，可多个）。
   口令 **绝不**经对话框询问（回填值会进会话记录）；服务端默认要求口令至少 6 位。
3. **提示用户在终端运行**（只给命令，由用户自己执行以隐藏输入口令）：
   `node dist/cli.js register --ws-url <服务器地址> --login <账号名>`（可选追加 `--tag <标签>`，可重复；`api_key` 可经已有 `~/.qwen/knowhub/config.json`、env `KNOWHUB_API_KEY` 或 `--api-key` 提供）。
4. 成功后终端输出 `注册成功：<账号名> -> <uid>`，新账号被设为当前 active 账号。提示用户随后可用 `/knowhub:create` 建库。

## 错误处理

- `invalid_params`（账号为空、含 `:`、口令为空、`--tag` 为空等）：指出具体原因，让用户修正后重新运行。
- `acc 失败: 422 policy violation`：服务端校验不通过（默认：账号只能含字母/数字/`.`/`_` 且 2–32 字符、口令至少 6 位），按规则修正后重试。
- `acc 失败: 409 ...`：账号已存在，换一个账号名重试。
- `acc 失败: 300 ...`：服务端要求补充验证（如 email/tel/captcha），本插件不支持自动验证，需按服务端要求处理。
- 连接超时 / 不可达：检查服务器地址与网络后重试。
