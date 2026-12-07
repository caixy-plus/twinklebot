<div align="center">

<img src="public/icon.png" width="110" alt="TwinkleBot" />

<h1>TwinkleBot</h1>

<p><strong>Your Cross-Platform Multi-Bot AI Workspace — Desktop, Mobile &amp; IM in One Place</strong></p>

<p>Chat with specialized AI assistants, delegate tasks to an isolated sandbox computer, connect your favorite models, and reach your bots from anywhere.</p>

<p>
  <a href="https://github.com/caixy-plus/twinklebot/releases/latest"><img src="https://img.shields.io/github/v/release/caixy-plus/twinklebot?style=flat-square&label=Release&color=blue" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Android%20%7C%20iOS-555555?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/Hot_Update-Core_%2B_Web_OTA-7c3aed?style=flat-square" alt="Core + Web OTA" />
  <a href="LICENSE"><img src="https://img.shields.io/github/license/caixy-plus/twinklebot?style=flat-square&label=License" alt="MIT License" /></a>
</p>

<p>
  <strong>English</strong> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="#highlights">Highlights</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#download--install">Download</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#safety--privacy">Safety &amp; Privacy</a> ·
  <a href="#for-developers">For Developers</a>
</p>

<br />

<img src="docs/screenshots/workspace-overview.png" width="880" alt="TwinkleBot Workspace Overview" />

</div>

---

## Highlights

- **Multi-Bot Workspace & Group Chats** — Starts with **Twinkle**, your main coordinator bot, and lets you create specialized assistants (researchers, coders, planners, and more) with custom avatars, isolated workspaces, and private or shared memory. Bring multiple bots together in a group chat and `@mention` them to collaborate on complex tasks.
- **Bot's Computer & Your Computer** — Give your bots a safe, isolated Ubuntu desktop sandbox (powered by OrbStack on macOS, WSL2 on Windows, or cloud Linux) with a live preview pane and one-click **Take Control**. When needed, allow controlled shell/file actions on your own computer—or background macOS window automation via KimiCU—governed by clear approval rules.
- **Rich Interactive Conversations** — Steer or stop a bot mid-turn without losing context, edit and resend earlier messages, quote replies, attach files, and interact with structured inline cards for choices, draft approvals, live HTML/SVG previews, secure credential entry, and file downloads.
- **Bring Your Own Models with Smart Routing** — Connect **Google Gemini**, **OpenAI**, **DeepSeek**, **MiniMax**, or any OpenAI-compatible API. Automatic 3-tier smart routing (**Fast / Standard / Deep** + Image) picks the right model for each step, tracks token usage, and keeps costs under your chosen budget.
- **Everywhere You Work** — Run natively on **macOS, Windows, and Linux**, pair your **Android or iOS** phone over local Wi-Fi QR code or built-in remote relay, and connect **Feishu (Lark)** or **Telegram** bots that share the exact same conversation history, memory, and files.
- **Skills Store, Encrypted Vault & Schedules** — Built-in web search, browser automation, desktop control, and AI image generation work out of the box. Install Feishu, Telegram, Email, KimiCU, or custom skills from the Skills Store, store sensitive passwords in an AES-256-GCM encrypted vault, schedule recurring tasks with Cron, and receive seamless OTA updates.

---

## Screenshots

### Skills & Channel Integrations
Connect email accounts, IM bots (Feishu / Telegram), macOS desktop automation, or custom skills in a few clicks.

<p align="center">
  <img src="docs/screenshots/skills-store.png" width="820" alt="TwinkleBot Skills Store" />
</p>

### Multi-Provider Setup & 3-Tier Smart Routing
Combine models from Gemini, OpenAI, DeepSeek, MiniMax, and custom endpoints, and assign them to Fast, Medium, Advanced, and Image tiers.

<p align="center">
  <img src="docs/screenshots/models-routing.png" width="820" alt="TwinkleBot Models and Smart Routing" />
</p>

---

## Download & Install

Prebuilt desktop installers and signed Android APKs are available on [GitHub Releases](https://github.com/caixy-plus/twinklebot/releases):

| Platform | Package | Download |
| :--- | :--- | :--- |
| **macOS** (Apple Silicon / Intel) | `.dmg` / `.zip` | [Latest Release](https://github.com/caixy-plus/twinklebot/releases/latest) |
| **Windows** (x64) | `.exe` (Installer) / `.zip` | [Latest Release](https://github.com/caixy-plus/twinklebot/releases/latest) |
| **Linux** (x64) | `.AppImage` / `.tar.gz` | [Latest Release](https://github.com/caixy-plus/twinklebot/releases/latest) |
| **Android** | Signed `.apk` | [Latest Release](https://github.com/caixy-plus/twinklebot/releases/latest) |
| **All Versions** | Installers & release notes | [All Releases](https://github.com/caixy-plus/twinklebot/releases) |

---

## Quick Start

### Desktop & Mobile App (Recommended)

1. **Install**: Download the installer for your OS (or Android APK) from [Latest Release](https://github.com/caixy-plus/twinklebot/releases/latest).
2. **Connect a Model**: Complete the quick onboarding wizard—or open **Settings → Models & Routing**—and add your Gemini, OpenAI, DeepSeek, MiniMax, or compatible API key.
3. **Start Chatting**: Chat with **Twinkle**, create specialized bots, or enable **Bot's Computer** (via OrbStack on macOS or WSL2 Ubuntu on Windows) to let bots browse and run tools inside an isolated Linux desktop.

### Run from Source or CLI (`Node.js >= 22.13`)

```bash
# 1. Clone and install dependencies
git clone https://github.com/caixy-plus/twinklebot.git
cd twinklebot
npm install

# 2. (Optional) Provision the Ubuntu sandbox desktop executor
./scripts/deploy-executor.sh

# 3. Build and start the local workspace (http://127.0.0.1:3230)
npm start

# Or run a single task directly from the terminal
npm run cli -- "Summarize today's release notes"
```

> [!TIP]
> You can store API keys in a local `.env` file (such as `GEMINI_API_KEY`) or configure all providers directly inside the app UI.

---

## Safety & Privacy

- **Local-First & Authenticated Remote Access** — The local workspace binds to loopback (`127.0.0.1`) by default. Mobile pairing uses short-lived 6-digit codes with automatic lockout, and Remote Relay enforces token authentication.
- **Sandbox vs. Host Guardrails** — Operations inside **Bot's Computer** run safely in an isolated sandbox, while actions on **Your Computer** follow explicit `Always Allow / Ask Every Time / Never Allow` rules with inline approval cards.
- **Automatic Sensitive-Path Protection** — System directories, shell startup files, browser debug profiles, `.env` files, SSH/cloud keys (`.ssh`, `.aws`, `.gnupg`), and vault files are blocked from unauthorized reads or writes.
- **Zero-Leak Credential Vault** — Passwords and tokens are encrypted locally with AES-256-GCM. AI models only receive opaque references—never raw secrets.

---

## For Developers

Configure runtime rules, lifecycle hooks, and portable workflow skills in the [agent extensions guide](docs/agent-extensions.md) and [HTTP hook reference](docs/agent-hooks.md).

<details>
<summary><b>Architecture Overview</b></summary>

```mermaid
%%{init: {'theme': 'neutral'}}%%
flowchart LR
  subgraph Clients["Clients & Channels"]
    Desktop["Electron Desktop / Web App"]
    Mobile["Capacitor Mobile (Android / iOS)"]
    IM["Feishu / Telegram Bot"]
  end

  subgraph Core["TwinkleBot Core"]
    Router["3-Tier Smart Router (Fast / Medium / Advanced + Image)"]
    Collab["Multi-Bot Collaboration & Group Chats"]
    Memory["Dual-Layer Memory & Encrypted Vault"]
    OTA["Cron Scheduler & Core / Web OTA"]
  end

  subgraph Exec["Execution Surfaces"]
    BotPC["Bot's Computer (Ubuntu XFCE Sandbox + noVNC)"]
    HostPC["Your Computer (Host Shell & Files)"]
    KimiCU["KimiCU MCP (macOS Background Window Control)"]
    Chrome["Browser Engines (Sandbox CDP / Headless / Debug)"]
  end

  Desktop --> Core
  Mobile -->|"LAN QR Pairing / Remote Relay"| Core
  IM -->|"WebSocket / Long Polling / Webhook"| Core
  Core --> BotPC
  Core --> HostPC
  Core --> KimiCU
  Core --> Chrome
```

</details>

<details>
<summary><b>Project Structure</b></summary>

```text
twinklebot/
├── src/
│   ├── shared/              # Shared types, DTOs, i18n, skills catalog & versioning helpers
│   ├── server/              # HTTP / WebSocket server & API route handlers
│   ├── agent/               # Agent loop, smart router, policy engine, model drivers & tools
│   ├── store/               # Atomic JSON / NDJSON persistence for sessions, schedules & vault
│   ├── lib/                 # LAN discovery, pairing, remote relay, Feishu/Telegram, mail, MCP & host bridge
│   ├── electron/            # Electron main process, tray, supervisor & Core OTA updater
│   ├── web/                 # React 19 + Vite frontend SPA & SSR entry
│   ├── cli/                 # Interactive CLI runner
│   └── landing/             # Landing page source
├── electron/                # Electron preload scripts & tray UI
├── public/                  # Static assets, stylesheets & compiled web bundles
├── executor/                # Ubuntu sandbox daemon (Python 3 stdlib) & unit tests
├── android/ & ios/          # Capacitor native mobile projects
├── scripts/                 # Build, OTA packaging, version sync, sandbox setup & E2E runners
├── test/                    # Unit/integration tests & tiered E2E suites (test/e2e/)
└── version-policy.json      # Single source of truth for shell versions & API capabilities
```

</details>

<details>
<summary><b>Build &amp; Packaging Commands</b></summary>

```bash
# Typecheck, full build, and OTA package generation
npm run typecheck
npm run build:ts
npm run build:ota

# Desktop development & packaging (Electron)
npm run electron:dev
npm run electron:dist:mac
npm run electron:dist:win
npm run electron:dist:linux

# Mobile web bundle & Android APK builds
npm run mobile:build:web
npm run mobile:sync:android
npm run mobile:apk:release

# Sync native shell versions (only when native shell layers change)
npm run version:bump -- --dry-run
```

</details>

<details>
<summary><b>Testing &amp; Tiered E2E Suite</b></summary>

```bash
# Unit & Python executor tests
npm test
npm run test:py

# Tiered Chrome E2E suites & coverage audit
npm run test:e2e:list
npm run test:e2e:p0
npm run test:e2e:p1
npm run test:e2e:all
npm run e2e:sync-check
npm run e2e:audit
```

</details>

---

## Community & License

- Feedback, bug reports, and ideas: [GitHub Issues](https://github.com/caixy-plus/twinklebot/issues) · [Discussions](https://github.com/caixy-plus/twinklebot/discussions) · [Releases](https://github.com/caixy-plus/twinklebot/releases)
- Pull requests are welcome! Before submitting, please run `npm run typecheck`, `npm test`, and `npm run e2e:audit`.

Licensed under the [MIT License](LICENSE).
