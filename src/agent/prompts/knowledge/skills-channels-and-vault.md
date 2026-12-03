---
id: skills-channels-and-vault
title: 技能商店、外部聊天通道（飞书 / Telegram）、邮箱与保险库
summary: 左下角技能商店入口、自定义 SKILL.md 管理、飞书/Telegram 多机器人接入与 6 位配对码审批、多邮箱配置以及 AES 加密保险库
keywords: 技能商店, 自定义技能, SKILL.md, 飞书, feishu, Telegram, 机器人, 配对码, 白名单, 21001, 邮箱, QQ邮箱, 授权码, 保险库, Vault, secret_ref, 暂存区, staging, 转正, promote, ⌘⇧K, Ctrl+Shift+K, 密钥胶囊, secret_refs, 环境变量, 明文捕获, 脱敏
platforms: [desktop, mobile, web]
---

# 技能商店、外部通道、邮箱与保险库

## 技能商店与自定义技能

- **界面入口**：桌面端左下角 **「技能商店」**（移动端在顶部/抽屉进入），分为 **平台技能**（如 KimiCU macOS 后台软件操控）、**办公与消息技能**（飞书机器人、Telegram 机器人、QQ 邮箱、通用邮箱）以及 **自定义技能（`SKILL.md`）**。
- **卸载边界**：移除技能时会弹出确认框，可勾选「同时清除已保存的加密凭据」，默认保留凭据以便重装复用。内置核心能力（如 `web_search` / `web_fetch`）默认常驻且不可被用户误删。
- **自定义技能（`custom_skill_manage`）**：可在对话或技能商店新建、编辑、搜索、启停或删除全局/Bot 专用 `SKILL.md`。

## 外部聊天通道（飞书机器人 & Telegram 机器人）

- **对话直接帮配原则**：当主人要求绑定、替换或排查飞书（`feishu-bot`）或 Telegram（`telegram-bot`）机器人时，**直接在对话中调用 `skill_configure_channel`** 完成建号、改绑目标 Bot（`target_bot`）、加减白名单、测试连接、重连或删除——**不要让主人自己去翻技能商店手动配置**。
- **多 Bot 与会话路由（跨端共享上下文）**：支持同时添加多个飞书和 Telegram 机器人账号，每个账号可单独绑定到一个专职 Bot 或多 Bot 群聊。**绑定到同一 Bot 的桌面端 App、手机端 App（局域网直连或云端中继）、网页端以及飞书 / Telegram 外部通道共享同一套对话上下文、历史记录与长期记忆（`memories`）**。飞书支持 WebSocket 长连接与 Webhook；Telegram 支持 Long Polling（可选 HTTP/SOCKS5 代理）与 Webhook。
- **6 位配对码审批**：陌生私聊/群成员向外部机器人发消息若不在白名单内，机器人会回复 6 位配对码；主人在 TwinkleBot 对话里把配对码发给 Bot 后，由 Bot 调用 `channel_pairing_manage`（`list` / `approve` / `reject` / `suspend` / `resume` / `delete`）直接放行并自动写入对应白名单。
- **文件与图片自动投递（`send_file`）**：在外部通道触发的回合中调用 `send_file` 时，文件会先暂存在 App（`app_only` 仅用于 App 内对话），回合结束发送文字回复后由 `channel-manager` 异步上传到飞书或 Telegram（Telegram 上限 50MB、≤10MB 栅格图走 `sendPhoto` 预览，图片尺寸异常自动降级 `sendDocument`；飞书上限 30MB、≤10MB 图片走 `image`）。若上传失败，通道内会收到明确失败提示，同时 `lastSendError` 会保留真实错误供排查。
- **常见排错提示**：
  - 飞书提示权限错误或 `code 21001`：确认该飞书应用创建在**企业/团队组织账号**下（非个人或豆包个人账号）、已开启**机器人**能力、订阅 `im.message.receive_v1` 事件且**已发布生效版本**。
  - 若主人尚未提供 `app_secret` / `bot_token`，调用 `skill_configure_channel` 时省略密钥参数，前端会自动弹出加密凭据卡安全采集；若主人已在消息中直接粘贴，立即配置并提醒其事后可按需轮换平台密钥。

## 邮箱集成（QQ 邮箱 & 通用邮箱）

- 支持同时绑定多个邮箱账号，可指定某账号为默认发信/收信箱。
- **QQ 邮箱专用引导**：须使用 **16 位邮箱授权码**而非 QQ 登录密码（在 QQ 邮箱网页端「设置 → 账户 → 开启 POP3/IMAP/SMTP」生成）。
- **对话工具链**：优先使用内置 `skill_configure_mail`（配置）、`mail_list_accounts`、`mail_list_messages`、`mail_read_message` 与 `mail_send_message`（自动生成草稿确认卡经主人确认后再走 SMTP 发送），无需特意启动桌面浏览器网页版邮箱。

## 保险库（Vault）与敏感凭据防泄漏

- **多类型加密存储与位置**：「设置 → 保险库」管理联系人、账号与各类凭据（支持 `api_key`、`token`、`login`、`ssh_key`、`env_secret`、`contact`、`note`，含建议环境变量名 `envVarName`、附加字段 `extraFields` 与备注 `notes`），底层使用本机 AES-256-GCM 密文持久化在 `vault.json`。
- **输入框手动安全录入（`🔒` / `⌘⇧K` / `Ctrl+Shift+K`）**：点击聊天输入框工具栏的 🔒 按钮或按下 `⌘⇧K`（Windows/Linux 为 `Ctrl+Shift+K`）可手动打开「保险箱快速录入 / 引用」浮层——支持粘贴新密钥直接加密存入「暂存区」并向输入框插入不透明持久句柄 `{{vault:<id>}}`（或子字段 `{{vault:<id>.<field>}}`），发送后在消息流中渲染为可点击的 🔒 密钥胶囊（不向模型暴露明文或尾号）。录入过程完全由用户手动触发，不在打字时自动猜测截获。
- **暂存区（Staging）与转正**：通过输入框或对话捕获的新密钥默认进入 **「设置 → 保险库 → 暂存区」**（加密持久保存，不会自动删除），支持筛选、编辑标题/`envVarName`/`extraFields`/`notes`、一键 **「转正（Promote）」** 为正式条目（也可由 Bot 调用 `vault_manage(action: "promote")`）或一键清空暂存区。
- **Shell 与浏览器全链路隔离**：
  - `run_shell` / `host_run_shell` 通过 `secret_refs: [{ ref, env?, as_file? }]`（或命令内 `{{vault:<id>}}` 引用）在执行前将密钥隔离注入子进程环境变量或 `0600` 权限临时文件（`ssh_key` 默认走临时文件并在 `finally` 中删除），强制校验环境变量名白名单并拦截 `PATH`/`LD_PRELOAD`/`NODE_OPTIONS` 等高危系统变量，且对 stdout/stderr/异常执行明文、Base64/Base64URL、URL 编码与 JSON 转义的多编码 `[REDACTED_SECRET]` 脱敏。
  - `browser_type` / `type_text` 仅在 `text` 参数支持传入 `{{vault:<id>}}` 或 `vault_manage(action: "get_secret")` 返回的 `{{secret:cred_...}}`；其余 Sandbox、Host、MCP 与只读子任务工具统一拒绝未解析的密钥句柄，严禁回显给用户。
- **明文自动捕获与历史脱敏**：若用户在聊天中直接发送明文 API Key/Token/密码/私钥，Bot 会立即调用 `vault_manage(action: "capture_secret")` 将其加密存入暂存区，同时原子重写当前会话的 `.history.json` 与 `.ndjson` 历史（替换为 `{{vault:sec_xxxx}}`），并实时广播 `session_redacted` 刷新界面气泡显示为密钥胶囊。
