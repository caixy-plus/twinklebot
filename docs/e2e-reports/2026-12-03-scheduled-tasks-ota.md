# TwinkleBot 分级 E2E 测试与缺陷诊断报告

- **生成时间**: `2026-12-03 23:42:34`
- **Git 提交**: `main` @ `208db60`
- **执行范围**: `aggregated`
- **用例目录基线**: 共登记 `16` 套件 / `135` 项原子用例（本轮实测 `42` 项，总耗时 `26.0s`）
- **报告类型**: 归档快照（docs/e2e-reports，已剥离本机临时截图路径依赖）

---

## 一、执行总览仪表盘

| 优先级 | 总用例数 | ✅ PASS | 🐞 BUG | 💡 UX_DESIGN | ⏭️ ENV_SKIP |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **P0** | **21** | 21 | 0 | 0 | 0 |
| **P1** | **12** | 12 | 0 | 0 | 0 |
| **P2** | **0** | 0 | 0 | 0 | 0 |
| **P3** | **9** | 9 | 0 | 0 | 0 |
| **合计** | **42** | **42** | **0** | **0** | **0** |

### 套件分项汇总

| 套件 | 级别 | 总数 | ✅ | 🐞 | 💡 | ⏭️ | 耗时 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `p0-onboarding-and-chat` | **P0** | 10 | 10 | 0 | 0 | 0 | 5.6s |
| `p0-security-multibot-and-pairing` | **P0** | 11 | 11 | 0 | 0 | 0 | 7.0s |
| `p1-collab-cards-and-messages` | **P1** | 12 | 12 | 0 | 0 | 0 | 7.6s |
| `p3-tray-resilience-and-chaos` | **P3** | 9 | 9 | 0 | 0 | 0 | 5.7s |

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
| **P0** | `P0-ONB-01` | `F1×D1` | ✅ PASS | 151ms | Onboarding / Session Bootstrap | 空工作台自动初始化唯一置顶管理员 Bot Twinkle 并弹出首屏引导遮罩 |
| **P0** | `P0-ONB-02` | `F1×D2` | ✅ PASS | 234ms | Onboarding / Providers | 引导页 4 类供应商预设切换、去重联动 3 档、测速(败/胜)与提交脱敏落盘 |
| **P0** | `P0-GEM-01` | `F1×D2` | ✅ PASS | 65ms | Gemini Driver | 原生 Gemini Interactions API 驱动链路：thought_tokens 计费与 invalid thought signature 自动剥离重试 |
| **P0** | `P0-CHAT-01` | `F1×D2` | ✅ PASS | 477ms | Chat / Composer | 单聊收发(Enter 发送 / Shift+Enter 换行)、自动改名、流式单气泡与状态徽章流转 |
| **P0** | `P0-CHAT-02` | `F1×D2` | ✅ PASS | 2526ms | Thinking Summarizer | 运行中单行思考摘要及工具名与路径拦截 |
| **P0** | `P0-CHAT-03` | `F1×D2` | ✅ PASS | 371ms | Agent Loop / Live Steering | 运行中 Live Steering 非打断插话：并行多 tool_call 中途插话自动补齐配对并续答 |
| **P0** | `P0-CHAT-04` | `F1×D1` | ✅ PASS | 551ms | Stop Detector / Control | 显式停止按钮 + 自然语言停止词('停下'/'stop')中止 vs 正常指令('stop nginx')区分 |
| **P0** | `P0-RELOAD-01` | `F1×D1` | ✅ PASS | 819ms | Session Persistence / Reload Recovery | F5 整页刷新后挂起审批态(awaiting_approval)无损恢复与错误提示跨端持久化同步关闭 |
| **P0** | `P0-CHAT-05` | `F1×D2` | ✅ PASS | 420ms | Agent Loop / Max Steps Continue | 单轮最大步数上限暂停(.max-steps-card)、尾步提醒、历史封口与点击「继续执行」无缝接续 |
| **P0** | `P0-CRYPTO-01` | `F1×D1` | ✅ PASS | 3ms | Local Crypto & Capabilities | 本地 AES-256-GCM 静态加密落盘、明文自动迁移、篡改容错与 8 项 backend apiCapabilities 宣告 |
| **P0** | `P0-SEC-01` | `F1×D1` | ✅ PASS | 7ms | Policy / Static Guard | 硬编码安全禁区强制拦截：.ssh / .env / *auth*.json / accounts / vault / .aws / .gnupg / devices.json / Keychain dump |
| **P0** | `P0-SEC-02` | `F1×D1` | ✅ PASS | 838ms | Interactive Approval | ApprovalCard 审批闭环：单次允许、暂不允许与 Escape 快捷键拒绝 |
| **P0** | `P0-SEC-03` | `F1×D1` | ✅ PASS | 2725ms | Policy AllowRules | ApprovalCard 始终允许持久化 allowRules 与 risk=high 不可绕过保护 |
| **P0** | `P0-SEC-04` | `F1×D2` | ✅ PASS | 1320ms | Credential Secret Ref & Vault Secret | CredentialCard + vault-secret-v1 全链路零泄漏：AES加密落盘、/reveal、vault_manage(get_secret)、browser_type 与 OS type_text 注入及跳过/OTP |
| **P0** | `P0-SEC-05` | `F1×D1` | ✅ PASS | 3ms | Dual-Computer Policy Matrix | 双电脑权限策略矩阵(PI-010/011)：宿主机 always/ask/off、只读放行、高危命令确认、沙盒 full vs restricted 与跨 Bot 工作区确认 |
| **P0** | `P0-BOT-01` | `F1×D1` | ✅ PASS | 593ms | Bot Lifecycle | 新建单聊 Bot(语义头像自动匹配)、右键克隆、清空历史与删除清理私有目录 |
| **P0** | `P0-BOT-02` | `F1×D1` | ✅ PASS | 102ms | Admin Bot Guard | 管理员 Bot 固顶与禁删双重保护(UI隐藏删除 + API 403/400) |
| **P0** | `P0-BOT-03` | `F1×D1` | ✅ PASS | 2ms | Workspace Isolation | 单 Bot 私有工作区目录隔离：跨 Bot 文件读取 403 与资料库隔离 |
| **P0** | `P0-BOT-04` | `F1×D2` | ✅ PASS | 592ms | Group Chat / Mention | 多选拉群、#mention-popover @Bot 自动补全点名路由与群聊发言者头部渲染 |
| **P0** | `P0-PAIR-01` | `F1×D2` | ✅ PASS | 352ms | LAN Device Auth & Pairing | 真实非回环局域网 IPv4 401 鉴权拦截 + 双标签 6 位配对码握手换取 deviceToken |
| **P0** | `P0-MEM-01` | `F1×D2` | ✅ PASS | 507ms | Auto & Explicit Memory System | 自动与显式双路径记忆系统(PI-016)：显式「记住」直存、自动触发静默落库(零推荐卡片)、异步快模型提炼去重/防密钥与兼容 /resolve 校验 |
| **P1** | `P1-GRP-01` | `F2×D2` | ✅ PASS | 1ms | Group Coordinator | 群聊协调器 4 项规则：最长前缀优先(@谷歌账号管家 vs @谷歌)、回复优先路由、职责打分选人与 MAX_GROUP_TURNS=3 |
| **P1** | `P1-COLLAB-01` | `F2×D2` | ✅ PASS | 495ms | Multi-Bot Collaboration | Agent 跨 Bot 工具链全实测(list_bots/create_bot/send_bot_message/4跳防环/create_bot_group/bot_manage) + 交流胶囊与抽屉 |
| **P1** | `P1-TOOL-01` | `F2×D2` | ✅ PASS | 76ms | Built-in System Bot Tools | 内置系统工具全覆盖：memory_manage / schedule_manage / vault_manage / workspace_search / library_manage / system_diagnostics / computer_provision / account_manage / skill_list / self_update / app_knowledge |
| **P1** | `P1-PROMPT-01` | `F2×D1` | ✅ PASS | 1ms | Modular Prompts & Prompt Loader | 主 Bot 组装系统提示词，按需读取跨域浏览器操作手册，并保留 UI、权限和动态配置 |
| **P1** | `P1-CARD-01` | `F2×D1` | ✅ PASS | 3318ms | Interactive ChoiceCard | ChoiceCard 提问卡全模式：单选、多选、多题步进 1/N、自定义输入与插话自动跳过(.is-superseded) |
| **P1** | `P1-CARD-02` | `F2×D1` | ✅ PASS | 519ms | Approval Rule Editor / DraftCard | ApprovalCard 自定义规则编辑器(.btn-edit-rule) + DraftCard 内联编辑确认/取消 |
| **P1** | `P1-MSG-01` | `F2×D1` | ✅ PASS | 342ms | Message Edit & Rewind | 历史用户消息内联「修改并重发」截断回滚 DOM / NDJSON / History 并重跑 |
| **P1** | `P1-MSG-02` | `F2×D1` | ✅ PASS | 265ms | Reply Anchor & Selection Quote | 消息悬停「回复此消息」锚点定位闪烁 + 正文划词浮窗(#selection-quote-toolbar)复制与多条引用筹码 |
| **P1** | `P1-MSG-03` | `F2×D2` | ✅ PASS | 516ms | Attachments & File Delivery | 三入口附件上传(选文件/粘贴图片/舞台拖拽) + 筹码移除 + FileAttachmentCard 下载与缺失置灰 |
| **P1** | `P1-MSG-04` | `F2×D2` | ✅ PASS | 154ms | HTML/SVG Sandboxed Preview | MarkupPreviewCard HTML/SVG 实时沙盒预览、无 allow-same-origin 隔离与全屏三档视口切换 |
| **P1** | `P1-SYNC-01` | `F2×D2` | ✅ PASS | 697ms | Realtime Transport / Multi-Tab Sync | 双桌面标签页实时同步 & 首连 /ws 失败自动降级 SSE(/api/events) + billing_updated 通道取证 |
| **P1** | `P1-INSP-01` | `F2×D2` | ✅ PASS | 1226ms | RightInspector / Memories / Scheduler | 右侧人设弹窗编辑保存、Bot 专属记忆 UI 启停开关注入/剥离 Prompt、例行定时任务 UI 弹窗 CRUD 与到期自动唤醒执行 |
| **P3** | `P3-ELEC-02` | `F3×D2` | ✅ PASS | 849ms | Electron Tray & Menu Commands | Electron 托盘 UI(electron/tray.html)实时状态推送/全按钮交互 + 全部 8 项原生菜单指令联动渲染层 |
| **P3** | `P3-RES-01` | `F2×D2` | ✅ PASS | 77ms | Agent Loop Resilience | Agent 死循环重复检测告警(repeatCount>=2)、finishReason='length' 截断工具拦截重试、markInterrupted 与孤立调用清洗 |
| **P3** | `P3-RES-03` | `F2×D2` | ✅ PASS | 33ms | Tool lifecycle hooks | 本机 HTTP 钩子可阻止创建 Bot 并为成功工具提供上下文，事件载荷不含人设 |
| **P3** | `P3-RES-02` | `F2×D2` | ✅ PASS | 7ms | Built-in Tools & Security Headers | web_search(DDG→Bing 回退)、web_fetch 正文抽取、workspace_search / library_manage 及 /api/workspace/file(.html/.svg/download)安全响应头 |
| **P3** | `P3-CHAOS-01` | `F3×D2` | ✅ PASS | 3ms | Security Redteam (SSRF & Traversal) | 安全红队：web_fetch 内网/元数据 SSRF 拦截、URL 空字节 \0、静态目录 .. 穿越与非法截图路径拦截 |
| **P3** | `P3-CHAOS-02` | `F3×D2` | ✅ PASS | 3467ms | Auth Redteam & Vertex Gate | 认证红队：配对码 5 次输错销毁锁定 403、已配对设备吊销即时 401 与非 GCP 伪造 Vertex 强制阻断 |
| **P3** | `P3-CHAOS-03` | `F3×D2` | ✅ PASS | 32ms | Storage Resilience & Body Limits | 存储损坏容错(.ndjson 混入半截非法行跳过不丢数据) + 超大 JSON 请求体拦截返回 413 |
| **P3** | `P3-CHAOS-04` | `F3×D2` | ✅ PASS | 1193ms | WebSocket Reconnect Sync | WebSocket 强制断线自动重连并无损追平断线期间产生的新消息 |
| **P3** | `P3-CHAOS-05` | `F3×D2` | ✅ PASS | 22ms | Bot Computer Provisioner & Updater | Bot 电脑环境探针与一键热更新状态机(probeBotComputerState / buildMacOrbExecutorDeployScript / updateBotComputer) |
