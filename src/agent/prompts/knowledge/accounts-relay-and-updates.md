---
id: accounts-relay-and-updates
title: 多账号架构、外网中继与版本热更新（OTA）机制
summary: 本地账号与云端账号术语约定、外网中继独立设置页流程、桌面/移动端扫码跨端互联以及严格壳-OTA 绑定与 Bot 自我更新
keywords: 本地账号, 云端账号, 切换账号, 外网中继, frpc, 二维码, 配对, 自连拦截, 版本更新, OTA, Core OTA, self_update, 回滚, 壳版本
platforms: [desktop, mobile, web]
---

# 账号、外网中继与更新

## 统一账号模型与产品术语

界面与用户对话统一使用「本地账号」「云端账号」「切换账号」。桌面自带一个不可删除的本地账号，还可添加云端账号；禁止将本机回环地址或自己的中继添加为远端账号。手机连接局域网电脑称本地账号，跨网连接称云端账号，断连时可在账号面板重新配对。

管理员可用 `account_manage` 查看脱敏账号、测试连接、配置或移除远端账号。工作区由用户在桌面左下角账号菜单或手机账号面板手动切换。

## 外网中继

使用桌面本地账号打开「设置 → 外网中继」（通用下方）。

1. 选「内置托管 frpc」，填写公网地址、端口、传输协议、WSS 路径和握手令牌；macOS 可开启防休眠。自有 Caddy、Nginx 或 Cloudflare Tunnel 则选「外部自建反代」。自备 VPS 可在「VPS 服务端配置生成」导出 `frps.toml`、`Caddyfile`。
2. 「保存并应用」后点「检测公网连通性」：带令牌应返回 200，匿名应返回 401/403。公网代理只转发到专用中继口（默认 3231）；HTTP、WebSocket、noVNC 均需 Bearer 令牌或由配对令牌换取的 HttpOnly Cookie。主监听 `127.0.0.1:3230` 保持本地，中继口禁改中继配置。
3. 在手机「云端账号 → 扫码添加」扫桌面二维码，或复制 `twinklebot://...` 配对链接。

## 版本更新与 self_update

- 纯提示词包由支持的运行时自动检查、校验并加载，包括知识库与官方工作流；手机连接的 Bot 随该运行时使用新提示词。
- 桌面 Core OTA 更新后端、前端、执行器与内置提示词。移动端 Web OTA 更新前端，可在「关于 TwinkleBot」检查。两者均不更新模型权重。
- 任一 Bot 可用 `self_update(action: "status" | "check")` 查询构建和兼容性。若返回 `shell-update-required`，下载新版安装包覆盖安装；OTA 需满足壳版本与移动 buildCode 门槛。
- 管理员可执行 `apply`，核对最低 Core OTA 壳版本与 SHA-256，活跃对话结束后切换内核，健康检查失败自动回滚。手动 `rollback` 可选上一稳定版（previous）或随包基线（builtin）。
