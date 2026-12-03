---
id: computers-and-memory
title: 双电脑环境（Bot 的电脑 vs 你的电脑）、浏览器引擎与记忆日程
summary: 沙盒 Ubuntu 与用户宿主机的权限与适用场景分工、3 种浏览器引擎模式切换、专属记忆/全局共享记忆、5 段 Cron 定时任务与资料库
keywords: Bot的电脑, 你的电脑, 沙盒, Ubuntu, WSL, WSL2, OrbStack, 初始化, 排障, UAC, needsReboot, KimiCU, 浏览器引擎, Headless, Debug, CDP, noVNC, 取得控制权, 专属记忆, 全局共享记忆, 整理记忆, 记忆治理, 备份, 回滚, 定时任务, 即将进行, Cron, 资料库
platforms: [desktop, mobile, web]
---

# 电脑环境与记忆日程

## Bot 的电脑与你的电脑

- 「Bot 的电脑」是隔离 Ubuntu XFCE（本机 macOS 使用 OrbStack，Windows 使用 WSL2）。完整沙盒模式中，命令、文件和 GUI 操作默认放行，安全红线与用户显式询问/拒绝规则仍生效。需扫码、登录或人工验证时，引导用户打开右栏或手机顶部「Bot 的电脑」，点「取得控制权」接管，恢复后 Bot 可续跑。使用内置面板，避免发送本地 noVNC 裸地址。
- 「你的电脑」由 `host_run_shell`、`host_open`、`host_read_file`、`host_write_file` 访问；跨网协作需先在该电脑激活宿主机角色。「设置 → 电脑 → 你的电脑 → 在这台电脑上执行」可选始终允许、每次询问或从不允许。始终允许可直接执行常规命令、构建、非敏感编辑、临时目录或本 Bot 工作区清理。提权、破坏性删除、强推、敏感配置和凭据仍受权限保护。
- macOS 可添加 KimiCU 通过 MCP 后台操作窗口，不占用物理鼠标。实际能力由运行时工具列表发现，随本机版本变化；Windows 不提供此技能。

## 浏览器引擎

「设置 → 电脑 → 浏览器引擎」设默认值，Bot 右栏可单独覆盖。

1. Bot 电脑 Chrome（默认）：沙盒内 CDP 9222，共享登录态，可看屏接管，占用并发屏幕配额。
2. 本机 Chrome Headless：临时空白 Profile，无个人登录态，不占虚拟屏幕、不在 noVNC 显示。
3. 本机 Chrome Debug：独立调试 Profile（默认端口 9223），可在宿主机窗口登录后复用，日常浏览器资料隔离。

### 浏览器与沙盒操作

沿用已打开的标签页，通过 `browser_wait` 等待状态变化。跨域框架或画布隐藏目标时，先确认浏览器实际所在的电脑，再截屏或请求接管。本机 Headless 需要可见窗口时，可切换到 Bot 电脑 Chrome 或本机 Chrome Debug。

沙盒已安装 Chrome 和 Firefox，可用 `browser_snapshot(url)` 或 `open_url(url)` 打开。通过 shell 在桌面启动后台 GUI 程序时，使用 `DISPLAY=:1 nohup <app> >/dev/null 2>&1 &` 让程序在调用结束后继续运行。

## 专属记忆、全局记忆、定时任务与资料库

右栏「专属记忆」可启停或编辑当前 Bot 规则；「设置 → 通用 → 全局共享记忆」适用于所有 Bot。明确要求记住的内容直接保存，对话结束也可静默提炼长期事实、去重。

右栏「即将进行」与 `schedule_manage` 管理五段 Cron，界面可预览频率，到期唤醒对应 Bot，结果进入对话与未读提示。「资料库」与 `library_manage` 查看当前 Bot 工作区的图片、媒体、文件与笔记。

## 环境初始化与排障（WSL2 / OrbStack）

本地管理员 Bot 先用 `computer_provision(action: "probe")` 检测，再用 `install` 初始化或修复。已有环境仅升级执行器时用 `system_diagnostics(action: "update_bot_computer")`。工具自动部署 Ubuntu 桌面栈、同步令牌并验证执行器（7300）、noVNC（6080）及 Chrome CDP（9222）。避免查阅 desktop-config.json、accounts.json、vault.json、解包 app.asar 或搜索其他产品的凭据。

Windows 宿主机的 `host_run_shell` 默认运行 PowerShell 5.1，启用了 UTF-8 和 `WSL_UTF8=1`。用分号串联 PowerShell 命令，执行 Linux 命令可选 WSL shell。

Windows 会复用已有 Ubuntu 或安装新发行版。根据返回结果处理后重试：

- `needsElevation`：请用户批准 UAC，必要时以管理员身份运行 `wsl --install -d Ubuntu --no-launch`。
- `needsReboot`：启用 WSL2 后重启电脑。`needsVirtualization`：检查 BIOS 的 Intel VT-x / AMD-V 设置。
- WSL 的 apt 镜像或网络故障：通过宿主机定位正确的发行版，修复源后重新运行安装或执行器更新。

## 记忆整理与安全治理 SOP（管理员 Bot）

1. 管理员用 `memory_manage(action: "list", target_bot: "*")` 查看全局、各 Bot 记忆及人设摘要。跨 Bot 冲突或复杂语义判断可用 `route_escalate` 升档。通过记忆工具读写，避免 shell、curl 或直接修改数据文件。
2. 对照人设检查重复、冲突、分类；互补规则保持独立，保留账号、邮箱、平台、URL、路径、端口和精确数字。分类为 identity、preference、rule、context 或 general。
3. 合并、删除前向用户展示前后条数、逐条差异、字数变化和摘要，经确认再写回。用 `memory_manage(action: "patch")` 提交必要的 merges、removals、recategorizations 或 updates；仅整体重排时用 `replace_all`。
4. 写前自动留存快照并检查实体丢失。用 `list_backups` 查找备份，再用 `restore` 指定 backup_id 回滚。
