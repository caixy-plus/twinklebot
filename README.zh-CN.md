<div align="center">

<img src="public/icon.png" width="110" alt="TwinkleBot" />

<h1>TwinkleBot</h1>

<p><strong>跨平台多 Bot 协同 AI 工作台 —— 桌面端、移动端与 IM 机器人一站打通</strong></p>

<p>自由创建各司其职的专属 AI 助手，配备独立隔离的沙箱电脑、主流大模型智能路由与全平台无缝触达。</p>

<p>
  <a href="https://github.com/caixy-plus/twinklebot/releases/latest"><img src="https://img.shields.io/github/v/release/caixy-plus/twinklebot?style=flat-square&label=Release&color=blue" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Android%20%7C%20iOS-555555?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/Hot_Update-Core_%2B_Web_OTA-7c3aed?style=flat-square" alt="Core + Web OTA" />
  <a href="LICENSE"><img src="https://img.shields.io/github/license/caixy-plus/twinklebot?style=flat-square&label=License" alt="MIT License" /></a>
</p>

<p>
  <a href="README.md">English</a> ·
  <strong>简体中文</strong>
</p>

<p>
  <a href="#核心亮点">核心亮点</a> ·
  <a href="#界面预览">界面预览</a> ·
  <a href="#下载与安装">下载与安装</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#安全与隐私">安全与隐私</a> ·
  <a href="#开发者参考">开发者参考</a>
</p>

<br />

<img src="docs/screenshots/workspace-overview.png" width="880" alt="TwinkleBot 工作台总览" />

</div>

---

## 核心亮点

- **多 Bot 协同与群聊工作台** — 默认配备主控助手 **Twinkle**，可按需创建研究员、代码审查、行程规划等专属 Bot；每个 Bot 拥有独立头像、工作区与记忆体系，并可在群聊中通过 `@提及` 自动协同完成复杂任务。
- **Bot 的电脑 & 你的电脑** — 为 Bot 提供安全隔离的 Ubuntu 桌面沙箱（macOS 支持 OrbStack、Windows 支持 WSL2、云端支持 Linux），支持实时画面预览与一键**取得控制权**人工接管；也可在明确授权规则下操作宿主机文件与命令行，或在 macOS 上配合 KimiCU 进行后台窗口自动化。
- **高交互对话体验** — 支持任务运行中随时**实时插话转向**或自然语言停止、消息就地编辑重发、划词引用回复、文件附件，以及多种内联交互卡片（快捷选择、草稿审批、HTML/SVG 实时预览、安全凭据录入与文件直下卡片）。
- **自带密钥 & 三档智能路由** — 支持接入 **Google Gemini**、**OpenAI**、**DeepSeek**、**MiniMax** 及各类 OpenAI 兼容接口；内置 **Fast / Medium / Advanced** + 生图模型智能分级路由，兼顾响应速度、推理质量与预算控制，并统一统计用量与费用。
- **全平台多端无缝触达** — 原生覆盖 **macOS、Windows、Linux** 桌面端与 **Android / iOS** 移动端（支持局域网扫码配对与内置外网中继），并可接入 **飞书（Feishu）** 与 **Telegram**，跨端共享同一套对话历史、记忆与文件。
- **技能商店、加密保险库与定时调度** — 开箱即用网页搜索、浏览器自动化、桌面控制与 AI 生图；通过技能商店一键启用飞书、Telegram、邮箱、KimiCU 或自定义技能；支持 AES-256-GCM 加密保险库、标准 Cron 定时任务与 Core + Web OTA 热更新。

---

## 界面预览

### 技能商店与多渠道接入
轻松管理内置能力，一键配置邮箱（QQ 邮箱 / 通用 IMAP·SMTP）、飞书、Telegram、macOS 桌面控制与自定义技能。

<p align="center">
  <img src="docs/screenshots/skills-store.png" width="820" alt="TwinkleBot 技能商店" />
</p>

### 多模型接入与三档智能路由
自由组合 Gemini、OpenAI、DeepSeek、MiniMax 与自定义端点，为轻量对话、主力执行、深度推理和图像生成分别绑定最合适的模型。

<p align="center">
  <img src="docs/screenshots/models-routing.png" width="820" alt="TwinkleBot 模型与智能路由设置" />
</p>

---

## 下载与安装

预编译桌面安装包与正式签名 Android APK 均发布在 [GitHub Releases](https://github.com/caixy-plus/twinklebot/releases)：

| 平台 | 安装包格式 | 下载入口 |
| :--- | :--- | :--- |
| **macOS**（Apple Silicon / Intel） | `.dmg` / `.zip` | [Latest Release](https://github.com/caixy-plus/twinklebot/releases/latest) |
| **Windows**（x64） | `.exe`（安装程序）/ `.zip` | [Latest Release](https://github.com/caixy-plus/twinklebot/releases/latest) |
| **Linux**（x64） | `.AppImage` / `.tar.gz` | [Latest Release](https://github.com/caixy-plus/twinklebot/releases/latest) |
| **Android** | 正式签名 `.apk` | [Latest Release](https://github.com/caixy-plus/twinklebot/releases/latest) |
| **全部版本** | 全平台安装包与更新日志 | [All Releases](https://github.com/caixy-plus/twinklebot/releases) |

---

## 快速上手

### 桌面端 / 移动端直接安装（推荐）

1. **下载安装**：前往 [Latest Release](https://github.com/caixy-plus/twinklebot/releases/latest) 下载并安装对应平台的客户端。
2. **接入模型**：在首次启动引导中——或打开「**设置 → 模型接入与路由**」——填写 Gemini、OpenAI、DeepSeek、MiniMax 或兼容接口的 API Key。
3. **开始使用**：与 **Twinkle** 对话、新建专属 Bot，或启用 **Bot 的电脑**（macOS 配合 OrbStack / Windows 配合 WSL2 Ubuntu），让助手在独立沙箱中安全浏览网页与执行命令。

### 从源码运行与命令行模式（`Node.js >= 22.13`）

```bash
# 1. 克隆仓库并安装依赖
git clone https://github.com/caixy-plus/twinklebot.git
cd twinklebot
npm install

# 2. （可选）部署 Ubuntu 沙箱桌面执行器
./scripts/deploy-executor.sh

# 3. 编译并启动本地工作台（默认监听 http://127.0.0.1:3230）
npm start

# 或通过 CLI 单次执行任务
npm run cli -- "帮我整理今天的发布日志"
```

> [!TIP]
> 模型密钥既可以写在本地 `.env` 文件中（例如 `GEMINI_API_KEY`），也可以启动应用后直接在设置界面中管理。

---

## 安全与隐私

- **本地优先与强鉴权远程访问** — 本地服务默认仅绑定回环地址（`127.0.0.1`）；移动端配对采用短时效 6 位配对码并带连续失败锁定；外网中继强制令牌鉴权。
- **沙箱与宿主机分级审批** — **Bot 的电脑**内部操作在隔离沙箱中自动流转；涉及**你的电脑**的文件与命令行操作则严格遵循「始终允许 / 每次询问 / 从不允许」规则并弹出内联审批卡片。
- **敏感路径双重拦截** — 自动拦截对系统目录、Shell 启动脚本、浏览器调试配置、`.env`、SSH/云凭据目录（`.ssh`、`.aws`、`.gnupg`）及保险库文件的未授权访问。
- **零泄漏凭据保险库** — 账号密码与令牌使用 AES-256-GCM 加密保存于本地，模型侧仅接触不透明占位引用，不会在提示词或日志中暴露明文密钥。

---

## 开发者参考

运行时的共享或专属规则、HTTP 生命周期钩子和 SKILL.md 技能包的用法见[智能体扩展说明](docs/agent-extensions.md)。

<details>
<summary><b>系统架构概览</b></summary>

```mermaid
%%{init: {'theme': 'neutral'}}%%
flowchart LR
  subgraph Clients["多端入口与消息渠道"]
    Desktop["Electron 桌面端 / Web 应用"]
    Mobile["Capacitor 移动端 (Android / iOS)"]
    IM["飞书 Feishu / Telegram Bot"]
  end

  subgraph Core["TwinkleBot Core"]
    Router["三档智能路由 (Fast / Medium / Advanced + Image)"]
    Collab["Multi-Bot 协同与群聊"]
    Memory["双层记忆 & 加密保险库"]
    OTA["Cron 调度 & Core / Web OTA"]
  end

  subgraph Exec["执行面与浏览器引擎"]
    BotPC["Bot 的电脑 (Ubuntu XFCE 沙箱 + noVNC)"]
    HostPC["你的电脑 (宿主机 Shell 与文件)"]
    KimiCU["KimiCU MCP (macOS 后台窗口控制)"]
    Chrome["浏览器引擎 (沙箱 CDP / Headless / Debug)"]
  end

  Desktop --> Core
  Mobile -->|"局域网扫码配对 / 外网中继"| Core
  IM -->|"WebSocket / Long Polling / Webhook"| Core
  Core --> BotPC
  Core --> HostPC
  Core --> KimiCU
  Core --> Chrome
```

</details>

<details>
<summary><b>目录结构</b></summary>

```text
twinklebot/
├── src/
│   ├── shared/              # 前后端共享类型、DTO、多语言、技能目录与版本策略工具
│   ├── server/              # HTTP / WebSocket 服务与各路由模块
│   ├── agent/               # Agent 执行循环、智能路由、权限策略、模型驱动与工具集
│   ├── store/               # 会话、定时任务与保险库的原子持久化存储
│   ├── lib/                 # 局域网发现、配对鉴权、外网中继、飞书/Telegram、邮件、MCP 与宿主机桥接
│   ├── electron/            # Electron 主进程、托盘、进程守护与 Core OTA 热更新
│   ├── web/                 # React 19 + Vite 前端 SPA 与 SSR 入口
│   ├── cli/                 # 命令行交互入口
│   └── landing/             # 官网展示页源码
├── electron/                # Electron 预加载脚本与托盘页面
├── public/                  # 静态资源、样式与编译后前端包
├── executor/                # Ubuntu 沙箱执行器（Python 3 标准库）与单元测试
├── android/ & ios/          # Capacitor 原生移动端工程
├── scripts/                 # 构建、OTA 打包、版本号同步、沙箱部署与 E2E 脚本
├── test/                    # 单元/集成测试与分层 E2E 测试套件（test/e2e/）
└── version-policy.json      # 壳版本、OTA 策略与 API 能力单一真源
```

</details>

<details>
<summary><b>构建与打包命令</b></summary>

```bash
# 类型检查、全量编译与生成 OTA 升级包
npm run typecheck
npm run build:ts
npm run build:ota

# Electron 桌面端开发与打包
npm run electron:dev
npm run electron:dist:mac
npm run electron:dist:win
npm run electron:dist:linux

# 移动端 Web 产物构建与 Android APK 打包
npm run mobile:build:web
npm run mobile:sync:android
npm run mobile:apk:release

# 同步原生壳版本号（仅在修改原生壳层时使用）
npm run version:bump -- --dry-run
```

</details>

<details>
<summary><b>测试与分层 E2E 套件</b></summary>

```bash
# 单元测试与 Python 沙箱测试
npm test
npm run test:py

# 分层 Chrome E2E 测试与覆盖率审计
npm run test:e2e:list
npm run test:e2e:p0
npm run test:e2e:p1
npm run test:e2e:all
npm run e2e:sync-check
npm run e2e:audit
```

</details>

---

## 社区与开源协议

- 问题反馈与功能建议：[GitHub Issues](https://github.com/caixy-plus/twinklebot/issues) · [Discussions](https://github.com/caixy-plus/twinklebot/discussions) · [Releases](https://github.com/caixy-plus/twinklebot/releases)
- 欢迎通过 Issue 和 Pull Request 参与贡献；提交前请确认 `npm run typecheck`、`npm test` 与 `npm run e2e:audit` 通过。

基于 [MIT License](LICENSE) 开源。
