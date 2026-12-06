# TwinkleBot 分级 E2E 测试与缺陷诊断报告

- **生成时间**: `2026-12-07 07:04:38`
- **Git 提交**: `codex/chat-scroll-ota` @ `a1b5c8c`
- **执行范围**: `aggregated`
- **用例目录基线**: 共登记 `16` 套件 / `135` 项原子用例（本轮实测 `21` 项，总耗时 `12.6s`）
- **报告类型**: 归档快照（docs/e2e-reports，已剥离本机临时截图路径依赖）

---

## 一、执行总览仪表盘

| 优先级 | 总用例数 | ✅ PASS | 🐞 BUG | 💡 UX_DESIGN | ⏭️ ENV_SKIP |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **P0** | **21** | 21 | 0 | 0 | 0 |
| **P1** | **0** | 0 | 0 | 0 | 0 |
| **P2** | **0** | 0 | 0 | 0 | 0 |
| **P3** | **0** | 0 | 0 | 0 | 0 |
| **合计** | **21** | **21** | **0** | **0** | **0** |

### 套件分项汇总

| 套件 | 级别 | 总数 | ✅ | 🐞 | 💡 | ⏭️ | 耗时 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `p0-onboarding-and-chat` | **P0** | 10 | 10 | 0 | 0 | 0 | 6.4s |
| `p0-security-multibot-and-pairing` | **P0** | 11 | 11 | 0 | 0 | 0 | 6.2s |

---

## 二、失败项诊断明细 (`BUG`)

🎉 本轮未发现 `BUG` 级别失败项。

---

## 三、体验与契约瑕疵 (`UX_DESIGN`)

本轮无新增 `UX_DESIGN` 记录。

---

## 四、原子用例逐条执行明细

| 优先级 | 用例 ID | 维度 | 状态 | 耗时 | 模块 | 用例标题 |
| :---: | :--- | :---: | :---: | :---: | :--- | :--- |
| **P0** | `P0-ONB-01` | `F1×D1` | ✅ PASS | 453ms | Onboarding / Session Bootstrap | 空工作台自动初始化唯一置顶管理员 Bot Twinkle 并弹出首屏引导遮罩 |
| **P0** | `P0-ONB-02` | `F1×D2` | ✅ PASS | 222ms | Onboarding / Providers | 引导页 4 类供应商预设切换、去重联动 3 档、测速(败/胜)与提交脱敏落盘 |
| **P0** | `P0-GEM-01` | `F1×D2` | ✅ PASS | 63ms | Gemini Driver | 原生 Gemini Interactions API 驱动链路：thought_tokens 计费与 invalid thought signature 自动剥离重试 |
| **P0** | `P0-CHAT-01` | `F1×D2` | ✅ PASS | 3356ms | Chat / Composer | 单聊收发(Enter 发送 / Shift+Enter 换行)、自动改名、流式单气泡与状态徽章流转 |
| **P0** | `P0-CHAT-02` | `F1×D2` | ✅ PASS | 632ms | Thinking Summarizer | 单行进度脱敏、任务清单展开、步骤切换与权限等待优先，关键阶段发现实时入聊、例行过程保持安静 |
| **P0** | `P0-CHAT-03` | `F1×D2` | ✅ PASS | 368ms | Agent Loop / Live Steering | 运行中 Live Steering 非打断插话：并行多 tool_call 中途插话自动补齐配对并续答 |
| **P0** | `P0-CHAT-04` | `F1×D1` | ✅ PASS | 545ms | Stop Detector / Control | 显式停止按钮 + 自然语言停止词('停下'/'stop')中止 vs 正常指令('stop nginx')区分 |
| **P0** | `P0-RELOAD-01` | `F1×D1` | ✅ PASS | 462ms | Session Persistence / Reload Recovery | F5 整页刷新后挂起审批态(awaiting_approval)无损恢复与错误提示跨端持久化同步关闭 |
| **P0** | `P0-CHAT-05` | `F1×D2` | ✅ PASS | 281ms | Agent Loop / Max Steps Continue | 单轮最大步数上限暂停(.max-steps-card)、尾步提醒、历史封口与点击「继续执行」无缝接续 |
| **P0** | `P0-CRYPTO-01` | `F1×D1` | ✅ PASS | 4ms | Local Crypto & Capabilities | 本地 AES-256-GCM 静态加密落盘、明文自动迁移、篡改容错与 8 项 backend apiCapabilities 宣告 |
| **P0** | `P0-SEC-01` | `F1×D1` | ✅ PASS | 6ms | Policy / Static Guard | 硬编码安全禁区强制拦截：.ssh / .env / *auth*.json / accounts / vault / .aws / .gnupg / devices.json / Keychain dump |
| **P0** | `P0-SEC-02` | `F1×D1` | ✅ PASS | 905ms | Interactive Approval | ApprovalCard 审批闭环：单次允许、暂不允许与 Escape 快捷键拒绝 |
| **P0** | `P0-SEC-03` | `F1×D1` | ✅ PASS | 625ms | Policy AllowRules | ApprovalCard 始终允许持久化 allowRules 与 risk=high 不可绕过保护 |
| **P0** | `P0-SEC-04` | `F1×D2` | ✅ PASS | 2291ms | Credential Secret Ref & Vault Secret | CredentialCard + vault-secret-v1 全链路零泄漏：AES加密落盘、/reveal、vault_manage(get_secret)、browser_type 与 OS type_text 注入及跳过/OTP |
| **P0** | `P0-SEC-05` | `F1×D1` | ✅ PASS | 3ms | Dual-Computer Policy Matrix | 双电脑权限策略矩阵(PI-010/011)：宿主机 always/ask/off、只读放行、高危命令确认、沙盒 full vs restricted 与跨 Bot 工作区确认 |
| **P0** | `P0-BOT-01` | `F1×D1` | ✅ PASS | 1086ms | Bot Lifecycle | 新建单聊 Bot(语义头像自动匹配)、右键克隆、清空历史与删除清理私有目录 |
| **P0** | `P0-BOT-02` | `F1×D1` | ✅ PASS | 123ms | Admin Bot Guard | 管理员 Bot 固顶与禁删双重保护(UI隐藏删除 + API 403/400) |
| **P0** | `P0-BOT-03` | `F1×D1` | ✅ PASS | 2ms | Workspace Isolation | 单 Bot 私有工作区目录隔离：跨 Bot 文件读取 403 与资料库隔离 |
| **P0** | `P0-BOT-04` | `F1×D2` | ✅ PASS | 500ms | Group Chat / Mention | 多选拉群、#mention-popover @Bot 自动补全点名路由与群聊发言者头部渲染 |
| **P0** | `P0-PAIR-01` | `F1×D2` | ✅ PASS | 123ms | LAN Device Auth & Pairing | 真实非回环局域网 IPv4 401 鉴权拦截 + 双标签 6 位配对码握手换取 deviceToken |
| **P0** | `P0-MEM-01` | `F1×D2` | ✅ PASS | 539ms | Auto & Explicit Memory System | 自动与显式双路径记忆系统(PI-016)：显式「记住」直存、自动触发静默落库(零推荐卡片)、异步快模型提炼去重/防密钥与兼容 /resolve 校验 |
