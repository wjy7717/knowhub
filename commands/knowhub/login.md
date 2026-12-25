---
description: 在 agent 内直接运行 knowhub 登录导引程序
disable-model-invocation: true
---

# /knowhub:login

在 agent 内用 `run_shell_command` 前台运行登录导引程序，不要只提示用户手动运行：

```bash
cd <knowhub 目录> && node dist/login.js
```

- knowhub 目录优先用当前工作区的 `knowhub/`；link 安装可读 `~/.qwen/extensions/knowhub/.qwen-extension-install.json` 的 `source`。
- 程序自行处理服务器 IP、端口默认 6060、用户名、密码与登录失败后的注册询问；api_key 编译时内置或由部署侧通过 `--api-key`/`KNOWHUB_API_KEY`/`~/.qwen/knowhub/config.json` 提供，不向用户询问；不要代答，也不要用 ask_user_question 或对话框收集密码。
- 如交互式终端未接收输入，提示用户按 `Ctrl+F` 聚焦 shell 输入；程序退出后按结果汇报，可继续 `/knowhub:create`。
