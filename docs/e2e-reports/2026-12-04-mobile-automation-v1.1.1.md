# TwinkleBot 分级 E2E 测试与缺陷诊断报告

- **生成时间**: `2026-12-04 14:38:02`
- **Git 提交**: `HEAD` @ `38fa92a`
- **执行范围**: `aggregated`
- **用例目录基线**: 共登记 `16` 套件 / `135` 项原子用例（本轮实测 `87` 项，总耗时 `95.8s`）
- **报告类型**: 归档快照（docs/e2e-reports，已剥离本机临时截图路径依赖）

---

## 一、执行总览仪表盘

| 优先级 | 总用例数 | ✅ PASS | 🐞 BUG | 💡 UX_DESIGN | ⏭️ ENV_SKIP |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **P0** | **21** | 21 | 0 | 0 | 0 |
| **P1** | **44** | 44 | 0 | 0 | 0 |
| **P2** | **13** | 13 | 0 | 0 | 0 |
| **P3** | **9** | 9 | 0 | 0 | 0 |
| **合计** | **87** | **87** | **0** | **0** | **0** |

### 套件分项汇总

| 套件 | 级别 | 总数 | ✅ | 🐞 | 💡 | ⏭️ | 耗时 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `p0-onboarding-and-chat` | **P0** | 10 | 10 | 0 | 0 | 0 | 8.1s |
| `p0-security-multibot-and-pairing` | **P0** | 11 | 11 | 0 | 0 | 0 | 7.4s |
| `p1-collab-cards-and-messages` | **P1** | 12 | 12 | 0 | 0 | 0 | 7.6s |
| `p1-mobile-ux-and-gestures` | **P1** | 7 | 7 | 0 | 0 | 0 | 20.8s |
| `p1-network-resilience-and-offline` | **P1** | 7 | 7 | 0 | 0 | 0 | 8.2s |
| `p1-sandbox-electron-and-bridge` | **P1** | 11 | 11 | 0 | 0 | 0 | 15.4s |
| `p1-skills-mail-and-mcp` | **P1** | 7 | 7 | 0 | 0 | 0 | 11.0s |
| `p2-settings-vault-and-permissions` | **P2** | 13 | 13 | 0 | 0 | 0 | 11.7s |
| `p3-tray-resilience-and-chaos` | **P3** | 9 | 9 | 0 | 0 | 0 | 5.6s |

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
| **P0** | `P0-ONB-01` | `F1×D1` | ✅ PASS | 764ms | Onboarding / Session Bootstrap | 空工作台自动初始化唯一置顶管理员 Bot Twinkle 并弹出首屏引导遮罩 |
| **P0** | `P0-ONB-02` | `F1×D2` | ✅ PASS | 1015ms | Onboarding / Providers | 引导页 4 类供应商预设切换、去重联动 3 档、测速(败/胜)与提交脱敏落盘 |
| **P0** | `P0-GEM-01` | `F1×D2` | ✅ PASS | 3591ms | Gemini Driver | 原生 Gemini Interactions API 驱动链路：thought_tokens 计费与 invalid thought signature 自动剥离重试 |
| **P0** | `P0-CHAT-01` | `F1×D2` | ✅ PASS | 494ms | Chat / Composer | 单聊收发(Enter 发送 / Shift+Enter 换行)、自动改名、流式单气泡与状态徽章流转 |
| **P0** | `P0-CHAT-02` | `F1×D2` | ✅ PASS | 288ms | Thinking Summarizer | 运行中单行思考摘要及工具名与路径拦截 |
| **P0** | `P0-CHAT-03` | `F1×D2` | ✅ PASS | 566ms | Agent Loop / Live Steering | 运行中 Live Steering 非打断插话：并行多 tool_call 中途插话自动补齐配对并续答 |
| **P0** | `P0-CHAT-04` | `F1×D1` | ✅ PASS | 554ms | Stop Detector / Control | 显式停止按钮 + 自然语言停止词('停下'/'stop')中止 vs 正常指令('stop nginx')区分 |
| **P0** | `P0-RELOAD-01` | `F1×D1` | ✅ PASS | 454ms | Session Persistence / Reload Recovery | F5 整页刷新后挂起审批态(awaiting_approval)无损恢复与错误提示跨端持久化同步关闭 |
| **P0** | `P0-CHAT-05` | `F1×D2` | ✅ PASS | 323ms | Agent Loop / Max Steps Continue | 单轮最大步数上限暂停(.max-steps-card)、尾步提醒、历史封口与点击「继续执行」无缝接续 |
| **P0** | `P0-CRYPTO-01` | `F1×D1` | ✅ PASS | 3ms | Local Crypto & Capabilities | 本地 AES-256-GCM 静态加密落盘、明文自动迁移、篡改容错与 8 项 backend apiCapabilities 宣告 |
| **P0** | `P0-SEC-01` | `F1×D1` | ✅ PASS | 8ms | Policy / Static Guard | 硬编码安全禁区强制拦截：.ssh / .env / *auth*.json / accounts / vault / .aws / .gnupg / devices.json / Keychain dump |
| **P0** | `P0-SEC-02` | `F1×D1` | ✅ PASS | 827ms | Interactive Approval | ApprovalCard 审批闭环：单次允许、暂不允许与 Escape 快捷键拒绝 |
| **P0** | `P0-SEC-03` | `F1×D1` | ✅ PASS | 799ms | Policy AllowRules | ApprovalCard 始终允许持久化 allowRules 与 risk=high 不可绕过保护 |
| **P0** | `P0-SEC-04` | `F1×D2` | ✅ PASS | 2942ms | Credential Secret Ref & Vault Secret | CredentialCard + vault-secret-v1 全链路零泄漏：AES加密落盘、/reveal、vault_manage(get_secret)、browser_type 与 OS type_text 注入及跳过/OTP |
| **P0** | `P0-SEC-05` | `F1×D1` | ✅ PASS | 3ms | Dual-Computer Policy Matrix | 双电脑权限策略矩阵(PI-010/011)：宿主机 always/ask/off、只读放行、高危命令确认、沙盒 full vs restricted 与跨 Bot 工作区确认 |
| **P0** | `P0-BOT-01` | `F1×D1` | ✅ PASS | 1173ms | Bot Lifecycle | 新建单聊 Bot(语义头像自动匹配)、右键克隆、清空历史与删除清理私有目录 |
| **P0** | `P0-BOT-02` | `F1×D1` | ✅ PASS | 243ms | Admin Bot Guard | 管理员 Bot 固顶与禁删双重保护(UI隐藏删除 + API 403/400) |
| **P0** | `P0-BOT-03` | `F1×D1` | ✅ PASS | 3ms | Workspace Isolation | 单 Bot 私有工作区目录隔离：跨 Bot 文件读取 403 与资料库隔离 |
| **P0** | `P0-BOT-04` | `F1×D2` | ✅ PASS | 642ms | Group Chat / Mention | 多选拉群、#mention-popover @Bot 自动补全点名路由与群聊发言者头部渲染 |
| **P0** | `P0-PAIR-01` | `F1×D2` | ✅ PASS | 169ms | LAN Device Auth & Pairing | 真实非回环局域网 IPv4 401 鉴权拦截 + 双标签 6 位配对码握手换取 deviceToken |
| **P0** | `P0-MEM-01` | `F1×D2` | ✅ PASS | 571ms | Auto & Explicit Memory System | 自动与显式双路径记忆系统(PI-016)：显式「记住」直存、自动触发静默落库(零推荐卡片)、异步快模型提炼去重/防密钥与兼容 /resolve 校验 |
| **P1** | `P1-GRP-01` | `F2×D2` | ✅ PASS | 1ms | Group Coordinator | 群聊协调器 4 项规则：最长前缀优先(@谷歌账号管家 vs @谷歌)、回复优先路由、职责打分选人与 MAX_GROUP_TURNS=3 |
| **P1** | `P1-COLLAB-01` | `F2×D2` | ✅ PASS | 471ms | Multi-Bot Collaboration | Agent 跨 Bot 工具链全实测(list_bots/create_bot/send_bot_message/4跳防环/create_bot_group/bot_manage) + 交流胶囊与抽屉 |
| **P1** | `P1-TOOL-01` | `F2×D2` | ✅ PASS | 78ms | Built-in System Bot Tools | 内置系统工具全覆盖：memory_manage / schedule_manage / vault_manage / workspace_search / library_manage / system_diagnostics / computer_provision / account_manage / skill_list / self_update / app_knowledge |
| **P1** | `P1-PROMPT-01` | `F2×D1` | ✅ PASS | 1ms | Modular Prompts & Prompt Loader | 主 Bot 组装系统提示词，按需读取跨域浏览器操作手册，并保留 UI、权限和动态配置 |
| **P1** | `P1-CARD-01` | `F2×D1` | ✅ PASS | 3469ms | Interactive ChoiceCard | ChoiceCard 提问卡全模式：单选、多选、多题步进 1/N、自定义输入与插话自动跳过(.is-superseded) |
| **P1** | `P1-CARD-02` | `F2×D1` | ✅ PASS | 572ms | Approval Rule Editor / DraftCard | ApprovalCard 自定义规则编辑器(.btn-edit-rule) + DraftCard 内联编辑确认/取消 |
| **P1** | `P1-MSG-01` | `F2×D1` | ✅ PASS | 328ms | Message Edit & Rewind | 历史用户消息内联「修改并重发」截断回滚 DOM / NDJSON / History 并重跑 |
| **P1** | `P1-MSG-02` | `F2×D1` | ✅ PASS | 269ms | Reply Anchor & Selection Quote | 消息悬停「回复此消息」锚点定位闪烁 + 正文划词浮窗(#selection-quote-toolbar)复制与多条引用筹码 |
| **P1** | `P1-MSG-03` | `F2×D2` | ✅ PASS | 361ms | Attachments & File Delivery | 三入口附件上传(选文件/粘贴图片/舞台拖拽) + 筹码移除 + FileAttachmentCard 下载与缺失置灰 |
| **P1** | `P1-MSG-04` | `F2×D2` | ✅ PASS | 292ms | HTML/SVG Sandboxed Preview | MarkupPreviewCard HTML/SVG 实时沙盒预览、无 allow-same-origin 隔离与全屏三档视口切换 |
| **P1** | `P1-SYNC-01` | `F2×D2` | ✅ PASS | 741ms | Realtime Transport / Multi-Tab Sync | 双桌面标签页实时同步 & 首连 /ws 失败自动降级 SSE(/api/events) + billing_updated 通道取证 |
| **P1** | `P1-INSP-01` | `F2×D2` | ✅ PASS | 1046ms | RightInspector / Memories / Scheduler | 右侧人设弹窗编辑保存、Bot 专属记忆 UI 启停开关注入/剥离 Prompt、例行定时任务 UI 弹窗 CRUD 与到期自动唤醒执行 |
| **P1** | `P1-MOB-04` | `F2×D2` | ✅ PASS | 4856ms | Mobile Layout, Tap Actions & Composer | 移动端零横向溢出护栏(375/390px 长命令卡片/表格/代码)、点击消息气泡弹出操作栏、Composer Enter 换行与更多菜单 |
| **P1** | `P1-MOB-05` | `F2×D2` | ✅ PASS | 5251ms | Mobile Deep Sheets & Drag Gestures | 移动端设置和抽屉：账号图标对齐、设置子页返回、记忆表单保存和取消、检查器和人设编辑、Bot 头像修改与上传草稿取消 |
| **P1** | `P1-MOB-06` | `F2×D2` | ✅ PASS | 359ms | Mobile OTA Updater UI | 移动端 OTA 热更新全 UI 链路(WebUpdater 检查/更新徽章 #mobile-update-btn/下载应用进度) |
| **P1** | `P1-MOB-07` | `F2×D2` | ✅ PASS | 709ms | Mobile Native Activity Notifications | 开启原生通知后仅在后台提醒，点击通知进入对应会话 |
| **P1** | `P1-MOB-08` | `F2×D2` | ✅ PASS | 7475ms | Mobile Cloud-Relay File Upload | 移动端(390×844 dist-web)云端中继慢上传防误锁门禁、上传中占位芯片、前后台切换与失败恢复后完整发送附件 |
| **P1** | `P1-MOB-09` | `F2×D2` | ✅ PASS | 281ms | Mobile Cloud-Relay Bot Computer noVNC | 移动端(390×844 dist-web)云端中继账号(:3231 __twinkleRelayIngress)跨源打开 Bot 电脑桌面(noVNC 子资源免 Cookie 401 + WebSocket 鉴权建连) |
| **P1** | `P1-MOB-10` | `F2×D2` | ✅ PASS | 1851ms | Mobile Track A/B Composer Vault & Prompt Store | 移动端 dist-web (375×667) Track A/B：#composer-vault-btn 零溢出暂存、零明文发送、.vault-capsule-pill 跳设置暂存区转正与 #mobile-tools-btn 纯提示词商店技能安装卸载 |
| **P1** | `P1-NET-01` | `F2×D2` | ✅ PASS | 572ms | NetworkStatusBanner Desktop | 桌面端统一弱网/重连/离线/恢复横幅(NetworkStatusBanner)四态生命周期、收起按钮、切换账号入口与浏览器离线区分 |
| **P1** | `P1-NET-02` | `F2×D2` | ✅ PASS | 671ms | WS Heartbeat & Exponential Backoff | 远端 WS 心跳 RTT 弱网感知、Pong 超时重连与 WS+SSE 双失败指数退避(reconnecting -> offline -> 恢复追平消息) |
| **P1** | `P1-NET-03` | `F2×D2` | ✅ PASS | 4095ms | API Client Slow/Stale Guard | HTTP 慢请求在途弱网提示、连续失败转离线与切换账号 STALE_ACCOUNT_EPOCH 中止陈旧请求 |
| **P1** | `P1-NET-04` | `F2×D2` | ✅ PASS | 1061ms | Account Disconnected Gate (Desktop) | 桌面端断连独占门禁页(AccountDisconnectedGate)：云端断连全屏锁定、禁止 Esc/快捷键穿透、仅允许刷新与切回本机，本机账号永不触发 |
| **P1** | `P1-NET-05` | `F2×D2` | ✅ PASS | 256ms | Account Disconnected Gate (Mobile) | 移动端(390×844 dist-web)断连独占门禁页(AccountDisconnectedGate)：局域网失联全屏锁定、内联配对/添加云端入口与一键切回在线云端恢复 |
| **P1** | `P1-NET-06` | `F2×D2` | ✅ PASS | 345ms | Foreground Resume Probe | 前台切回探活(visibilitychange)与浏览器 online/offline 恢复联动 |
| **P1** | `P1-NET-07` | `F2×D2` | ✅ PASS | 1230ms | Mobile Cloud QR Scan & Self-Connect Guard | 移动端(390×844 dist-web)纯本地/云端模型、QrScanner扫码添加跨电脑Cloud账号与桌面端禁止自连校验 |
| **P1** | `P1-SBOX-01` | `F1×D3` | ✅ PASS | 6295ms | Fullstack Sandbox | 全栈真沙盒闭环：Web UI → Node Agent → 真实 Python executor.py → 真实 Chrome 登录 + browser_tabs + send_file 投递卡片 |
| **P1** | `P1-SBOX-02` | `F1×D3` | ✅ PASS | 91ms | Sandbox Shared Profile | 共享 Chrome Profile 跨 Bot 登录态(Cookie + localStorage)与每 Bot 独立窗口并发 DOM 操作隔离 |
| **P1** | `P1-SBOX-03` | `F1×D3` | ✅ PASS | 452ms | Screen Lease Pool | 屏幕并发池 FIFO 排队、纯 CLI 零阻塞、调大上限实时唤醒与右侧排队状态徽章 |
| **P1** | `P1-SBOX-04` | `F1×D3` | ✅ PASS | 743ms | BotComputerOverlay / noVNC | noVNC 顶栏隐藏注入、人工独占接管(#pause-btn -> #resume-btn 补拍截图续跑)与群聊自动跟屏/手动切屏 |
| **P1** | `P1-SBOX-05` | `F1×D2` | ✅ PASS | 1247ms | Bot Computer Lifecycle Routes | Bot 电脑生命周期接口与设置页控件：/api/computer/status、displays、provision(管理员)、update 与 reset 释放屏幕 |
| **P1** | `P1-ELEC-01` | `F1×D3` | ✅ PASS | 3400ms | Electron Desktop Shell | 真实 Electron v45 主进程启动(短暂闪窗 3~5s 自动关闭)、端口冲突回退、IPC 桥与生产态非可信 OTA 拦截 |
| **P1** | `P1-ELEC-03` | `F1×D2` | ✅ PASS | 6ms | Electron Prefs & Desktop Control Routes | Electron 桌面偏好持久化(keepRunningInBackground)、损坏恢复与 /api/desktop/wake\|quit 路由契约 |
| **P1** | `P1-ELEC-04` | `F2×D3` | ✅ PASS | 1498ms | Electron Track A/B Capabilities & Vault | Electron 桌面壳 Track A/B 全链路：prompt-ota-v1 / vault-inline-v1 能力宣告、promptOtaStatus、#composer-vault-btn / ⌘⇧K 暂存加密与 #prompt-store-skills-section 渲染 |
| **P1** | `P1-OTA-01` | `F1×D3` | ✅ PASS | 1111ms | Web OTA Manager | 纯前端 OTA 热更新全周期：SHA-256 校验、Tar-Slip 拦截、热切静态目录固化与看门狗超时自动回滚 |
| **P1** | `P1-BRIDGE-01` | `F1×D3` | ✅ PASS | 13ms | Cloud Auth / Runtime Role Gate | 云端模式 Bearer 鉴权与静态隐藏 + 本地切 host_executor 角色 409 门控与切回 master 恢复 |
| **P1** | `P1-BRIDGE-02` | `F1×D3` | ✅ PASS | 514ms | Cloud↔Host WebSocket Bridge | 云端↔本地 /ws host_rpc_request 跨网宿主机操控(含全 5 工具与环境变量脱敏)及多宿主机切换 |
| **P1** | `P1-SKILL-01` | `F2×D1` | ✅ PASS | 281ms | Skills Store | 技能商店搜索/空搜索态/分类筛选/已添加入口/内置常驻标签禁删(400)、遮罩关闭与一键创建「邮箱管家」模板 Bot |
| **P1** | `P1-SKILL-02` | `F2×D1` | ✅ PASS | 616ms | Custom Skills | 自定义 SKILL.md 全 UI 生命周期(新建/校验/YAML预览/搜索/启停开关/内联编辑重命名/删除确认)与 Agent custom_skill_manage 全动作 |
| **P1** | `P1-SKILL-03` | `F2×D2` | ✅ PASS | 3397ms | Mail Integration (Custom Mail) | 通用邮箱表单全交互(域名预设/手动改Host保护/密码显隐/协议端口联动/测试/发自测信/两级返回) + Agent 查账号/收读/草稿确认发信 |
| **P1** | `P1-SKILL-04` | `F2×D2` | ✅ PASS | 1329ms | Mail Multi-Account & Diagnostics | 多邮箱账号全流程(PI-013)：新增第2账号、设为默认、单账号测试成功/认证失败诊断、内联编辑留空保密、POP3收读、删除单账号与兼容路由 |
| **P1** | `P1-SKILL-05` | `F2×D2` | ✅ PASS | 678ms | QQ Mail UI & Conversational Config | QQ邮箱专用表单(PI-013：16位授权码提示/短码校验/显隐/高级协议切换) + 对话式 skill_configure_mail 全动作与缺密凭据卡脱敏 |
| **P1** | `P1-SKILL-06` | `F2×D2` | ✅ PASS | 299ms | Skill Uninstall & Credential Cleanup | 技能安装/卸载确认 UI(PI-013)：商店添加、管理页/详情页移除取消、卸载保留加密凭据与勾选清除凭据边界 |
| **P1** | `P1-SKILL-07` | `F2×D2` | ✅ PASS | 4413ms | MCP Client & UI (kimi-cu) | KimiCU / Mobile MCP 配置与工具调用、env 脱敏与反自控、手机配对本机同源校验及多 Bot 渠道 |
| **P2** | `P2-SET-01` | `F3×D1` | ✅ PASS | 309ms | Settings General / Profile | 设置·通用：个人昵称保存(按钮+回车保存+空值防误存提示)与 6 色头像圆点切换(侧边栏联动 + 刷新持久化) |
| **P2** | `P2-SET-02` | `F3×D1` | ✅ PASS | 168ms | Settings General / Appearance | 设置·通用：浅色/深色/跟随系统三态主题(color-scheme 同步)、Bot 强调色 vs 默认黑灰与拼写检查(#message-input spellcheck)开关 |
| **P2** | `P2-SET-03` | `F3×D1` | ✅ PASS | 3776ms | Settings General / Compression & Global Memories | 设置·通用：上下文压缩 3 档预设卡(50%/75%/85%)、滑块、高级自定义规则与全局共享记忆 CRUD/启停/编辑/删除 |
| **P2** | `P2-SET-04` | `F3×D1` | ✅ PASS | 202ms | Settings Computer | 设置·电脑：宿主机策略 always/ask/off(切 off 自动关闭 MCP)与检测/健康状态联动 |
| **P2** | `P2-SET-05` | `F3×D1` | ✅ PASS | 548ms | Settings Permissions | 设置·权限：自动审核开关(#policy-auto-audit-toggle)与 askRules / allowRules 全套 UI 增删改 |
| **P2** | `P2-SET-06` | `F3×D1` | ✅ PASS | 340ms | Settings Vault | 设置·保险库 Vault：分类筛选、实时搜索、AES加密密码(#vault-password-input/查看/清除)与 UI 内联编辑/删除/PATCH |
| **P2** | `P2-SET-07` | `F3×D1` | ✅ PASS | 2167ms | Diagnostics & Capability Gate | 设置·关于与诊断(/api/system/diagnostics & /api/system/updates/check) + 连接 v1.0.0 旧节点动态隐藏 multi-display-v1 屏幕池控件 |
| **P2** | `P2-SET-08` | `F3×D1` | ✅ PASS | 208ms | LAN Toggle & Admin Provision Gate | LAN 开关读写(GET/POST /api/lan/settings)停用局域网发现 + 非管理员 Bot 调用 POST /api/computer/provision 返回 403 |
| **P2** | `P2-SET-09` | `F3×D1` | ✅ PASS | 511ms | Settings Shell, ConfirmDialog & Toast | 设置弹窗交互外壳(遮罩点击关闭/切 Tab 滚动复位/滚轮边界) + ConfirmDialog 取消/Escape 与 Toast 提示组件 |
| **P2** | `P2-SET-10` | `F3×D2` | ✅ PASS | 1059ms | Settings Relay / Remote Relay | 设置·外网中继(remote-relay-v1)：独立菜单(位于通用下方)、样式护栏、配置保存(/api/relay/config)、二维码配对(/api/relay/invite)、VPS模板(/api/relay/templates)、探活(/api/relay/control\|ping)与共享账号目录(/api/accounts) |
| **P2** | `P2-SET-11` | `F2×D2` | ✅ PASS | 966ms | Prompt Store Skills & Prompt OTA | Track A 纯提示词商店技能(#prompt-store-skills-section 安装/管理/卸载与 capability 门控) + 独立静默提示词 OTA(/api/system/diagnostics promptOtaStatus、loopback 热重载与回滚重置) |
| **P2** | `P2-SET-12` | `F2×D2` | ✅ PASS | 1364ms | Composer Inline Vault, Staging & Secret Isolation | Track B 输入框手动保险箱(#composer-vault-btn / ⌘⇧K / Escape)、零明文发送、消息胶囊跳转暂存区、编辑转正清空(POST /api/vault/stage\|promote, DELETE /api/vault/staging)与 Agent capture_secret 实时脱敏/secret_refs 隔离 |
| **P2** | `P2-SSR-01` | `F3×D1` | ✅ PASS | 114ms | SSR Static Markup & Render Parity | SSR 静态渲染入口(ssr-entry.js)全量校验：整页 App + 全部 StreamItem(含 max_steps/budget_warning/error/unread_divider) 与弱网横幅 |
| **P3** | `P3-ELEC-02` | `F3×D2` | ✅ PASS | 1104ms | Electron Tray & Menu Commands | Electron 托盘 UI(electron/tray.html)实时状态推送/全按钮交互 + 全部 8 项原生菜单指令联动渲染层 |
| **P3** | `P3-RES-01` | `F2×D2` | ✅ PASS | 81ms | Agent Loop Resilience | Agent 死循环重复检测告警(repeatCount>=2)、finishReason='length' 截断工具拦截重试、markInterrupted 与孤立调用清洗 |
| **P3** | `P3-RES-03` | `F2×D2` | ✅ PASS | 31ms | Tool lifecycle hooks | 本机 HTTP 钩子可阻止创建 Bot 并为成功工具提供上下文，事件载荷不含人设 |
| **P3** | `P3-RES-02` | `F2×D2` | ✅ PASS | 11ms | Built-in Tools & Security Headers | web_search(DDG→Bing 回退)、web_fetch 正文抽取、workspace_search / library_manage 及 /api/workspace/file(.html/.svg/download)安全响应头 |
| **P3** | `P3-CHAOS-01` | `F3×D2` | ✅ PASS | 3ms | Security Redteam (SSRF & Traversal) | 安全红队：web_fetch 内网/元数据 SSRF 拦截、URL 空字节 \0、静态目录 .. 穿越与非法截图路径拦截 |
| **P3** | `P3-CHAOS-02` | `F3×D2` | ✅ PASS | 2833ms | Auth Redteam & Vertex Gate | 认证红队：配对码 5 次输错销毁锁定 403、已配对设备吊销即时 401 与非 GCP 伪造 Vertex 强制阻断 |
| **P3** | `P3-CHAOS-03` | `F3×D2` | ✅ PASS | 30ms | Storage Resilience & Body Limits | 存储损坏容错(.ndjson 混入半截非法行跳过不丢数据) + 超大 JSON 请求体拦截返回 413 |
| **P3** | `P3-CHAOS-04` | `F3×D2` | ✅ PASS | 1494ms | WebSocket Reconnect Sync | WebSocket 强制断线自动重连并无损追平断线期间产生的新消息 |
| **P3** | `P3-CHAOS-05` | `F3×D2` | ✅ PASS | 22ms | Bot Computer Provisioner & Updater | Bot 电脑环境探针与一键热更新状态机(probeBotComputerState / buildMacOrbExecutorDeployScript / updateBotComputer) |
