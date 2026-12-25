---
name: ask
description: knowhub 入口路由：按情境告诉你该用哪个 /knowhub:* 命令或 skill（账号/建库/写/读/分享/权限/删除）。
disable-model-invocation: true
---

# /knowhub:ask 入口路由

你不记得每个命令，所以来问。本 skill 是一张**地图**：按情境指路，告诉你该用哪个入口、何时用。

**只提示，不代触发**：knowhub 的 16 个命令与 `manage` skill 都是 `disable-model-invocation: true`，只能由用户亲自输入 `/knowhub:<命令>` 触发；本 skill 无法替用户触发它们，给出建议后由用户自己敲命令。`recall` 是模型可自主调用的只读召回，不需要斜杠。

**描述前先读原文**：下面的摘要只供定位。在说明某个命令具体做什么、或建议跳过某步之前，先读对应的 `commands/knowhub/<名>.md`（或 `skills/<名>/SKILL.md`），以原文为准。

## 起步 / 账号

先有账号、先登录，才能建库读写。账号与密码只在终端隐藏输入、**不进对话框**；api_key 属部署配置，不向用户询问。

- 配置检查 / 登录引导 → `/knowhub:login`（agent 内前台运行 `node dist/login.js`；先看状态可跑 `node dist/cli.js check`，程序按提示处理服务器 IP、端口默认 6060、用户名、密码）。
- 已有账号、未登录 → `/knowhub:login`（在 agent 内启动 `node dist/login.js`；服务器地址与用户 token 同存 `~/.qwen/knowhub/im.credentials.json`）。
- 尚无账号 → 登录返回 401 时程序会询问是否注册；也可在终端运行 `node dist/cli.js register`（同样隐藏输入）。
- 登出（清本地 token，影响所有项目）→ 终端 `node dist/cli.js logout`（TTY 二次确认）。
- 注销账号（**不可逆**，删服务端账号及其群与全部消息）→ `/knowhub:delete-account`（引导终端 `node dist/cli.js delete-account`）。

## 建库 / 绑定

先有绑定库，写入/读取才有落点。

- 新建知识库（问库名 + 公开/私人，自动绑定当前项目）→ `/knowhub:create`。
- 列出本项目知识库、切换当前绑定 → `/knowhub:libs`。
- 凭群 topic 加入别人的库（joinGroup + subscribe + 登记）→ `/knowhub:import`。
- 发现公开知识库（用 tag `knowhub:lib` 经 fnd 检索公开库）→ `/knowhub:discover`（选中后 `/knowhub:import`）。
- 工具报 `not_bound`（未绑定）→ 先 `/knowhub:create` 或 `/knowhub:libs`。
- 项目键自动取 git origin → `project-name.txt` → 工作区目录名（一般不再报 `no_project_key`）；要自定义项目名 → 终端 `node dist/cli.js project-name <项目名>`。

## 写入知识（手动，预览一次）

写入永远经用户斜杠命令 + 对话框预览一次确认；模型不自动写库。总规范见 `skills/manage`。

- 推送一条新知识（整理为标题+正文+分类 → 查重 → 预览 → `memory_put`）→ `/knowhub:push`。
- 更新既有知识（查旧条 → 改字段 → 预览 → 发一条**新消息**，无稳定键、旧条仍在）→ `/knowhub:update`。
- 写入公约（数据不是对话、标题+正文+分类标签、敏感值自行避免、只写 PROJECT 记忆）→ `skills/manage`。

## 读取知识

- 按提示词拆关键词/日期搜索 → 模型摘要 → 注入上下文或导出 → `/knowhub:read`（读取技能）。
- 浏览当前绑定库时间线（无关键词、ts 降序标新、≤4 选项分页、二级菜单）→ `/knowhub:browse`。
- 提取记忆 / 模型自动召回（只读）：调用 `skills/recall`（model-invocable），由它前台派 `knowhub-recall` subagent（快速模型）搜索当前绑定库，把相关条目注入当前上下文（不需斜杠，模型自主判断）。
- 导出到宿主 **PROJECT** 记忆（`memory_export`，只写 PROJECT、不写 USER、不手改 MEMORY.md）→ `/knowhub:read` 或 `/knowhub:browse` 的出口选项。

## 分享 / 协作

- 邀请成员入群（仅 owner，手输 uid，整库全历史，**收不回**）→ `/knowhub:share`。
- 凭 topic 导入别人的库 → `/knowhub:import`。

## 权限 / 成员管理（owner）

- 权限配置（授/收成员 D、改 mode、改群默认 defacs）→ `/knowhub:access`。
- 移出成员（需 A，**不封禁**；公开库被移出者仍可凭 topic 回群）→ `/knowhub:kick`。
- 封禁 / 解除封禁（`mode=N` 持久禁入；`unban=true` 解除）→ `/knowhub:ban`。

## 删除 / 解散（不可逆，二次确认）

- 删条目（默认 Tinode 原生**软删**仅自己隐藏；`hard=true` **硬删**全员清空需 D）→ `/knowhub:delete`。
- 解散整库（仅 owner，删全部消息与成员，**不可逆**）→ `/knowhub:dissolve`。

## 未读提示 / statusLine

- 安装页脚未读提示（写宿主 `ui.statusLine`，需重启会话）→ 终端 `node dist/cli.js statusline-install`。
- 开/关本项目未读提示 → 终端 `node dist/cli.js statusline-display <on|off>`。

## 常见错误 → 入口

| 报错 | 入口 |
|---|---|
| `not_configured` / `not_logged_in` | `/knowhub:login`（先 `node dist/cli.js check`，或终端 `node dist/login.js`） |
| `no_project_key` | 终端 `node dist/cli.js project-name <项目名>` |
| `not_bound` | `/knowhub:create` 或 `/knowhub:libs` |
| `403` / 需 D 权限 | `/knowhub:access`（owner 授权） |

## 公约速记

写入手动且预览一次；删除/解散二次确认并明示后果；选择对话框每屏 ≤4 选项；凭据（账号/口令/api_key）只在终端隐藏输入、不进对话框；读出口写宿主记忆只写 PROJECT。