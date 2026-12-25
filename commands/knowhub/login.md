---
description: 登录 knowhub（运行纯 TS 登录导引程序）
disable-model-invocation: true
---

# /knowhub:login

提示用户在终端运行登录导引程序：

```bash
node dist/login.js
```

所有流程由登录程序负责：检测服务器是否已配置并询问是否修改、填写服务器 IP 与端口默认 6060、api_key、用户名、密码，以及登录失败时询问是否注册。

- 不要在终端外收集密码或 api_key，也不要用 ask_user_question 或对话框代问。
- 登录成功后即可使用 `/knowhub:create` 等 `/knowhub:*` 命令。
