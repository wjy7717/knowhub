---
description: 登录或配置 knowhub 服务器地址（先跑配置自检，按结果引导终端登录或配置服务器）
disable-model-invocation: true
---

# /knowhub:login 登录与服务器配置

只做引导：**不要用对话框收集口令或 api_key**（敏感值只在终端隐藏输入）；不要用 `run_shell_command` 代跑会询问口令的命令。命令参数：`{{args}}`（可能为空）。

## 流程

1. **运行配置自检**（只读本地配置，不联网、不收集凭据）：
   `node dist/cli.js check`
   读取输出中的「结论」与「下一步」。需要时可用 `ask_user_question` 确认非敏感参数（如服务器地址或账号名），但绝不询问口令或 api_key。
2. **按自检结论引导用户在终端操作**（只给命令，由用户自己执行以隐藏输入）：
   - 结论「需要配置服务器」：服务器地址与用户 token 保存在同一用户级文件 `~/.qwen/knowhub/im.credentials.json`（0600；顶层 `serverUrl` 字段，形如 `ws://host:port/v0/channels`）。可让用户运行 `node dist/cli.js login --ws-url <服务器地址>` 一步配置并登录（推荐，避免手改 JSON）；配置完成后再跑一次 `node dist/cli.js check` 查看是否还需要登录。
   - 结论「需要登录」：提示用户在终端运行 `node dist/cli.js login`（口令与 api_key 隐藏输入、只保存 token；服务器地址会优先从 `im.credentials.json` 的 `serverUrl` 读取）。
   - 结论「配置正常」：告知当前已登录，可直接开始使用，例如 `/knowhub:create` 建库或其他 `/knowhub:*` 命令。
3. 服务端尚无账号时，可在终端运行 `node dist/cli.js register` 创建（同样隐藏输入），成功后回到 `/knowhub:login` 重新自检。

## 错误处理

- `invalid_params`（服务器地址为空/非法等）：指出具体原因，让用户修正后重新运行自检或登录。
- 连接超时 / 不可达：检查 `~/.qwen/knowhub/im.credentials.json` 中 `serverUrl` 与网络后重试。
- `login 失败` / 401：账号或口令不匹配，让用户核对后重新运行 `node dist/cli.js login`。
- `acc 失败: 409 ...`：注册时账号已存在，换一个账号名重试。
