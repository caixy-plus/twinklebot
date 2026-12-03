---
id: skills-channels-and-vault
title: 技能商店、外部聊天通道（飞书 / Telegram）、邮箱与保险库
summary: 左下角技能商店入口、自定义 SKILL.md 管理、飞书/Telegram 多机器人接入与 6 位配对码审批、多邮箱配置以及 AES 加密保险库
keywords: 技能商店, 自定义技能, SKILL.md, 飞书, feishu, Telegram, 机器人, 配对码, 白名单, 21001, 邮箱, QQ邮箱, 授权码, 保险库, Vault, secret_ref, 暂存区, staging, 转正, promote, ⌘⇧K, Ctrl+Shift+K, 密钥胶囊, secret_refs, 环境变量, 明文捕获, 脱敏
platforms: [desktop, mobile, web]
---

# 技能、通道、邮箱与保险库

## 技能商店与自定义技能

桌面左下角或手机列表顶部可打开技能商店。平台技能按宿主机支持情况提供；办公与消息技能包括飞书、Telegram、QQ 与通用邮箱。支持纯提示词更新的运行时还提供官方工作流。用 `custom_skill_manage` 管理全局或 Bot 专用 SKILL.md。移除集成时默认保留加密凭据，可勾选清除。内置网页搜索与抓取常驻。

在支持的 macOS 宿主机上，到「技能商店 → 平台技能」添加 KimiCU。已安装但无法连通时，在该技能的「配置」中选择「测试连接」。

## 外部聊天通道（飞书 / Telegram）

- 在对话中用 `skill_configure_channel` 管理账号、绑定 Bot 或群聊、设置白名单、测试与重连。缺少密钥时省略该参数以打开凭据卡，已捕获的密钥使用引用。同一 Bot 在桌面、手机、网页和外部通道共享历史与记忆。
- 飞书支持 WebSocket 与 Webhook；Telegram 支持长轮询（可配 HTTP/SOCKS5 代理）与 Webhook。遇飞书 21001，检查企业应用是否开启机器人、订阅 `im.message.receive_v1` 并发布版本。
- 未在白名单的用户会收到 6 位配对码。在 App 对话中由 Bot 用 `channel_pairing_manage` 列表、批准、拒绝、暂停、恢复或删除配对，批准后加入对应白名单。
- 外部通道回合的 `send_file` 在文字回复后异步投递文件。Telegram 上限 50MB，≤10MB 栅格图走照片，尺寸异常退回文档；飞书上限 30MB，≤10MB 图片走图片消息。失败时查看通道提示与 `lastSendError`。

## 邮箱集成

用 `skill_configure_mail` 添加 QQ 或通用邮箱，可连接多个账号并指定默认账号。QQ 邮箱网页「设置 → 账户」开启 POP3/IMAP/SMTP 后生成 16 位授权码。用 `mail_list_accounts`、`mail_list_messages` 和 `mail_read_message` 查阅，`mail_send_message` 经用户确认草稿后通过 SMTP 发送。

## 保险库与敏感凭据

「设置 → 保险库」以 AES-256-GCM 加密持久保存 api_key、token、login、ssh_key、env_secret、contact、note，可附环境变量名、扩展字段与备注。

- 输入框点 🔒 或按 ⌘⇧K / Ctrl+Shift+K 手动录入密钥或引用已有条目，插入 `{{vault:<id>}}` 或 `{{vault:<id>.<field>}}`。新密钥进暂存区（Staging），持久保留至用户清理；可筛选、编辑、清空，或点击「转正」及使用 `vault_manage(action: "promote")` 转为正式条目。
- 用户已经发出明文时，用 `vault_manage(action: "capture_secret")` 捕获并加密暂存。当前会话历史替换为句柄，`session_redacted` 刷新聊天气泡；展示密钥胶囊时隐藏明文与尾号。
- Shell 用 `secret_refs: [{ ref, env?, as_file? }]` 或命令中的保险库句柄在执行时注入；SSH 私钥默认使用用后删除的 0600 临时文件。高风险环境变量如 PATH、LD_PRELOAD、NODE_OPTIONS 受限，输出和错误中出现的明文及其常见编码会脱敏。
- `browser_type` / `type_text` 的 text 可用持久句柄或 `get_secret` 取得的临时 `{{secret:cred_...}}`。其他工具仅按声明的能力处理引用，避免将未解析的句柄传入通用工具。
