---
id: chat-cards-and-workflows
title: 聊天交互卡片、消息操作与多 Bot 群聊协同机制
summary: 聊天流中提问卡、草稿卡、凭据卡、审批卡、HTML/SVG 预览卡与文件投递卡的用法，以及引用、编辑重发、Live Steering 与群聊点名规则
keywords: 提问卡, ChoiceCard, 草稿卡, DraftCard, 凭据卡, CredentialCard, 审批卡, ApprovalCard, 预览卡, SVG, HTML, 文件卡, send_file, 引用回复, 划词引用, 修改并重发, 插话, Live Steering, 停止, 继续执行, 群聊, @Bot, 克隆
platforms: [desktop, mobile, web]
---

# 聊天卡片与多 Bot 协作

## 对话内交互卡片

- 提问卡（`ask_user_choice`）支持单选、多选、多题与自填。桌面输入框失焦时按 1–6 或 A–F 选择；用户直接发消息时跳过挂起的问题。
- 草稿卡（`propose_draft`、`mail_send_message`）可编辑主题和正文，再确认或取消对外发送。
- 凭据卡（`request_credential` 或通道缺密时触发）安全接收密码、验证码等，可选存入保险库；工具使用不透明的 `secret_ref`。
- 审批卡允许或拒绝待审批操作，可通过规则编辑器保存放行或询问规则。
- Markdown 的 `html`、`svg` 代码块生成隔离预览，支持底色（浅色、透明格、深色）、刷新、复制或查看源码、全屏切换视口。
- `send_file` 将工作区或下载目录的文件投递为可打开、定位、下载的卡片。源文件缺失或移出工作区后卡片显示不可用。

## 消息操作

桌面悬停或手机轻触气泡后可回复指定消息，点击引用跳回原文。选中文字可复制或加入下一条消息，支持多条引用。修改历史用户消息并重发会截断其后的历史，再从修改处执行；需要保留旧对话可先「分享」保存快照。

点「+」选文件、粘贴图片或拖入聊天区即可附加，单文件上限 10MB。运行中补充消息通过 Live Steering 在工具返回后加入上下文。「停止」按钮或明确停止本轮的口令会中止执行，要求停服务（如 stop nginx）仍按任务处理。达到步数上限后点「继续执行」可接续原上下文。

## 多 Bot 协同与群聊路由

每个 Bot 独立拥有人设、工作区、资料库、专属记忆与定时任务。右栏「派生专职新 Bot 并交接」可带记忆克隆。Bot 可用 `list_bots`、`create_bot`、`send_bot_message`（最多 4 跳）、`workspace_search` 协作；点击交流胶囊可查看详情。

群聊支持回复指定 Bot、@BotName 点名和按职责自动选人。引用回复优先路由给原 Bot，点名按最长前缀匹配；每轮最多连续接力 3 个 Bot 回合。群设置可增删或调整成员顺序。
