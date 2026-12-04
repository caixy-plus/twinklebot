# TwinkleBot 分级 E2E 测试与缺陷诊断报告

- **生成时间**: `2026-12-04 16:16:00`
- **Git 提交**: `HEAD` @ `c741d43`
- **执行范围**: `affected+p0`
- **用例目录基线**: 共登记 `16` 套件 / `135` 项原子用例（本轮实测 `58` 项，总耗时 `53.1s`）
- **报告类型**: 归档快照（docs/e2e-reports，已剥离本机临时截图路径依赖）

---

## 一、执行总览仪表盘

| 优先级 | 总用例数 | ✅ PASS | 🐞 BUG | 💡 UX_DESIGN | ⏭️ ENV_SKIP |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **P0** | **21** | 21 | 0 | 0 | 0 |
| **P1** | **14** | 14 | 0 | 0 | 0 |
| **P2** | **14** | 14 | 0 | 0 | 0 |
| **P3** | **9** | 9 | 0 | 0 | 0 |
| **合计** | **58** | **58** | **0** | **0** | **0** |

### 套件分项汇总

| 套件 | 级别 | 总数 | ✅ | 🐞 | 💡 | ⏭️ | 耗时 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `p0-onboarding-and-chat` | **P0** | 10 | 10 | 0 | 0 | 0 | 6.6s |
| `p0-security-multibot-and-pairing` | **P0** | 11 | 11 | 0 | 0 | 0 | 6.7s |
| `p1-mobile-ux-and-gestures` | **P1** | 7 | 7 | 0 | 0 | 0 | 17.9s |
| `p1-skills-mail-and-mcp` | **P1** | 7 | 7 | 0 | 0 | 0 | 9.7s |
| `p2-micro-ui-markdown-and-shortcuts` | **P2** | 14 | 14 | 0 | 0 | 0 | 6.9s |
| `p3-tray-resilience-and-chaos` | **P3** | 9 | 9 | 0 | 0 | 0 | 5.2s |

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
| **P0** | `P0-ONB-01` | `F1×D1` | ✅ PASS | 484ms | Onboarding / Session Bootstrap | 空工作台自动初始化唯一置顶管理员 Bot Twinkle 并弹出首屏引导遮罩 |
| **P0** | `P0-ONB-02` | `F1×D2` | ✅ PASS | 224ms | Onboarding / Providers | 引导页 4 类供应商预设切换、去重联动 3 档、测速(败/胜)与提交脱敏落盘 |
| **P0** | `P0-GEM-01` | `F1×D2` | ✅ PASS | 62ms | Gemini Driver | 原生 Gemini Interactions API 驱动链路：thought_tokens 计费与 invalid thought signature 自动剥离重试 |
| **P0** | `P0-CHAT-01` | `F1×D2` | ✅ PASS | 3497ms | Chat / Composer | 单聊收发(Enter 发送 / Shift+Enter 换行)、自动改名、流式单气泡与状态徽章流转 |
| **P0** | `P0-CHAT-02` | `F1×D2` | ✅ PASS | 413ms | Thinking Summarizer | 单行进度脱敏、任务清单展开、步骤切换与权限等待优先 |
| **P0** | `P0-CHAT-03` | `F1×D2` | ✅ PASS | 371ms | Agent Loop / Live Steering | 运行中 Live Steering 非打断插话：并行多 tool_call 中途插话自动补齐配对并续答 |
| **P0** | `P0-CHAT-04` | `F1×D1` | ✅ PASS | 453ms | Stop Detector / Control | 显式停止按钮 + 自然语言停止词('停下'/'stop')中止 vs 正常指令('stop nginx')区分 |
| **P0** | `P0-RELOAD-01` | `F1×D1` | ✅ PASS | 616ms | Session Persistence / Reload Recovery | F5 整页刷新后挂起审批态(awaiting_approval)无损恢复与错误提示跨端持久化同步关闭 |
| **P0** | `P0-CHAT-05` | `F1×D2` | ✅ PASS | 465ms | Agent Loop / Max Steps Continue | 单轮最大步数上限暂停(.max-steps-card)、尾步提醒、历史封口与点击「继续执行」无缝接续 |
| **P0** | `P0-CRYPTO-01` | `F1×D1` | ✅ PASS | 3ms | Local Crypto & Capabilities | 本地 AES-256-GCM 静态加密落盘、明文自动迁移、篡改容错与 8 项 backend apiCapabilities 宣告 |
| **P0** | `P0-SEC-01` | `F1×D1` | ✅ PASS | 6ms | Policy / Static Guard | 硬编码安全禁区强制拦截：.ssh / .env / *auth*.json / accounts / vault / .aws / .gnupg / devices.json / Keychain dump |
| **P0** | `P0-SEC-02` | `F1×D1` | ✅ PASS | 866ms | Interactive Approval | ApprovalCard 审批闭环：单次允许、暂不允许与 Escape 快捷键拒绝 |
| **P0** | `P0-SEC-03` | `F1×D1` | ✅ PASS | 723ms | Policy AllowRules | ApprovalCard 始终允许持久化 allowRules 与 risk=high 不可绕过保护 |
| **P0** | `P0-SEC-04` | `F1×D2` | ✅ PASS | 3168ms | Credential Secret Ref & Vault Secret | CredentialCard + vault-secret-v1 全链路零泄漏：AES加密落盘、/reveal、vault_manage(get_secret)、browser_type 与 OS type_text 注入及跳过/OTP |
| **P0** | `P0-SEC-05` | `F1×D1` | ✅ PASS | 2ms | Dual-Computer Policy Matrix | 双电脑权限策略矩阵(PI-010/011)：宿主机 always/ask/off、只读放行、高危命令确认、沙盒 full vs restricted 与跨 Bot 工作区确认 |
| **P0** | `P0-BOT-01` | `F1×D1` | ✅ PASS | 639ms | Bot Lifecycle | 新建单聊 Bot(语义头像自动匹配)、右键克隆、清空历史与删除清理私有目录 |
| **P0** | `P0-BOT-02` | `F1×D1` | ✅ PASS | 67ms | Admin Bot Guard | 管理员 Bot 固顶与禁删双重保护(UI隐藏删除 + API 403/400) |
| **P0** | `P0-BOT-03` | `F1×D1` | ✅ PASS | 3ms | Workspace Isolation | 单 Bot 私有工作区目录隔离：跨 Bot 文件读取 403 与资料库隔离 |
| **P0** | `P0-BOT-04` | `F1×D2` | ✅ PASS | 498ms | Group Chat / Mention | 多选拉群、#mention-popover @Bot 自动补全点名路由与群聊发言者头部渲染 |
| **P0** | `P0-PAIR-01` | `F1×D2` | ✅ PASS | 152ms | LAN Device Auth & Pairing | 真实非回环局域网 IPv4 401 鉴权拦截 + 双标签 6 位配对码握手换取 deviceToken |
| **P0** | `P0-MEM-01` | `F1×D2` | ✅ PASS | 581ms | Auto & Explicit Memory System | 自动与显式双路径记忆系统(PI-016)：显式「记住」直存、自动触发静默落库(零推荐卡片)、异步快模型提炼去重/防密钥与兼容 /resolve 校验 |
| **P1** | `P1-MOB-04` | `F2×D2` | ✅ PASS | 1379ms | Mobile Layout, Tap Actions & Composer | 移动端零横向溢出护栏(375/390px 长命令卡片/表格/代码)、点击消息气泡弹出操作栏、Composer Enter 换行与更多菜单 |
| **P1** | `P1-MOB-05` | `F2×D2` | ✅ PASS | 6190ms | Mobile Deep Sheets & Drag Gestures | 移动端设置和抽屉：账号图标对齐、设置子页返回、记忆表单保存和取消、检查器和人设编辑、Bot 头像修改与上传草稿取消 |
| **P1** | `P1-MOB-06` | `F2×D2` | ✅ PASS | 367ms | Mobile OTA Updater UI | 移动端 OTA 热更新全 UI 链路(WebUpdater 检查/更新徽章 #mobile-update-btn/下载应用进度) |
| **P1** | `P1-MOB-07` | `F2×D2` | ✅ PASS | 798ms | Mobile Native Activity Notifications | 首次通知授权、自动化实时活动引导、拒绝后不重复申请与后台通知跳转 |
| **P1** | `P1-MOB-08` | `F2×D2` | ✅ PASS | 7453ms | Mobile Cloud-Relay File Upload | 移动端(390×844 dist-web)云端中继慢上传防误锁门禁、上传中占位芯片、前后台切换与失败恢复后完整发送附件 |
| **P1** | `P1-MOB-09` | `F2×D2` | ✅ PASS | 283ms | Mobile Cloud-Relay Bot Computer noVNC | 移动端(390×844 dist-web)云端中继账号(:3231 __twinkleRelayIngress)跨源打开 Bot 电脑桌面(noVNC 子资源免 Cookie 401 + WebSocket 鉴权建连) |
| **P1** | `P1-MOB-10` | `F2×D2` | ✅ PASS | 1405ms | Mobile Track A/B Composer Vault & Prompt Store | 移动端 dist-web (375×667) Track A/B：#composer-vault-btn 零溢出暂存、零明文发送、.vault-capsule-pill 跳设置暂存区转正与 #mobile-tools-btn 纯提示词商店技能安装卸载 |
| **P1** | `P1-SKILL-01` | `F2×D1` | ✅ PASS | 275ms | Skills Store | 技能商店搜索/空搜索态/分类筛选/已添加入口/内置常驻标签禁删(400)、遮罩关闭与一键创建「邮箱管家」模板 Bot |
| **P1** | `P1-SKILL-02` | `F2×D1` | ✅ PASS | 594ms | Custom Skills | 自定义 SKILL.md 全 UI 生命周期(新建/校验/YAML预览/搜索/启停开关/内联编辑重命名/删除确认)与 Agent custom_skill_manage 全动作 |
| **P1** | `P1-SKILL-03` | `F2×D2` | ✅ PASS | 3118ms | Mail Integration (Custom Mail) | 通用邮箱表单全交互(域名预设/手动改Host保护/密码显隐/协议端口联动/测试/发自测信/两级返回) + Agent 查账号/收读/草稿确认发信 |
| **P1** | `P1-SKILL-04` | `F2×D2` | ✅ PASS | 838ms | Mail Multi-Account & Diagnostics | 多邮箱账号全流程(PI-013)：新增第2账号、设为默认、单账号测试成功/认证失败诊断、内联编辑留空保密、POP3收读、删除单账号与兼容路由 |
| **P1** | `P1-SKILL-05` | `F2×D2` | ✅ PASS | 632ms | QQ Mail UI & Conversational Config | QQ邮箱专用表单(PI-013：16位授权码提示/短码校验/显隐/高级协议切换) + 对话式 skill_configure_mail 全动作与缺密凭据卡脱敏 |
| **P1** | `P1-SKILL-06` | `F2×D2` | ✅ PASS | 523ms | Skill Uninstall & Credential Cleanup | 技能安装/卸载确认 UI(PI-013)：商店添加、管理页/详情页移除取消、卸载保留加密凭据与勾选清除凭据边界 |
| **P1** | `P1-SKILL-07` | `F2×D2` | ✅ PASS | 3724ms | MCP Client & UI (kimi-cu) | KimiCU / Mobile MCP 配置与工具调用、env 脱敏与反自控、手机配对本机同源校验及多 Bot 渠道 |
| **P2** | `P2-UI-01` | `F3×D1` | ✅ PASS | 152ms | Avatar Editor / Preset | 右侧头像编辑器：13形状×11颜色切换、恢复默认与名称输入框回车保存 |
| **P2** | `P2-UI-02` | `F3×D2` | ✅ PASS | 3822ms | Avatar Editor / AI & Upload | 右侧头像编辑器：AI 生成头像(含 SVG 降级)与本地上传大图 Canvas 裁剪 128×128 PNG |
| **P2** | `P2-UI-03` | `F3×D1` | ✅ PASS | 407ms | Sidebar Badges & Header Share | 侧边栏微状态：未读蓝点累加/切入清零(touch:false)+.unread-divider 分割线、清空历史(.empty-state)与顶部分享克隆 |
| **P2** | `P2-UI-04` | `F3×D1` | ✅ PASS | 175ms | MarkdownRenderer | Markdown 全语法细节与安全：H1~H6/引用/嵌套列表(.msg-sublist)/有序起始/删除线/分隔线/复选框/snake_case 保护与 javascript: 拦截 |
| **P2** | `P2-UI-05` | `F3×D1` | ✅ PASS | 160ms | Markdown Code & Table Copy | 代码块一键复制与 GFM 表格行数徽章 + 复制 TSV 到剪贴板 |
| **P2** | `P2-UI-06` | `F3×D1` | ✅ PASS | 141ms | MarkupPreviewCard Micro | HTML/SVG 预览卡全套微交互：浅色/透明格/深色三态底色循环、刷新、复制源码与切源码视图 |
| **P2** | `P2-UI-07` | `F3×D1` | ✅ PASS | 43ms | Library & Lightbox | 右侧资料库 all/media/file 全筛选、超 5 项展开/收起(#library-expand-btn)与真实大图灯箱(#image-lightbox-modal)开关 |
| **P2** | `P2-UI-08` | `F3×D1` | ✅ PASS | 5ms | useChatScrollPin | 长对话上滚脱离底部浮现「回到底部」(#scroll-bottom-btn)点击平滑吸底 |
| **P2** | `P2-UI-09` | `F3×D1` | ✅ PASS | 127ms | Composer IME & Size Guard | 中文 IME compositionend 50ms 窗口按 Enter 防误发 + 上传 >10MB 文件拦截弹 Toast |
| **P2** | `P2-UI-10` | `F3×D1` | ✅ PASS | 1003ms | Splitters & Responsive Collapse | 左右双分栏拖拽调宽(#left-splitter & #right-splitter 边界限制) + 窄屏 <920px 折叠检查器与 <720px 自动紧凑侧栏恢复 |
| **P2** | `P2-UI-11` | `F3×D1` | ✅ PASS | 196ms | Search Palette & Help Dialog | ⌘K 全局搜索命令面板(快捷键呼出 + GET /api/search + 点击 Bot/消息结果跳转)与快捷键帮助弹窗(#shortcuts-help-dialog) |
| **P2** | `P2-UI-12` | `F3×D1` | ✅ PASS | 409ms | useGlobalShortcuts | 全局快捷键(⌘, / ⌘\ / ⌘I / 无焦点 1~6 & A~F 秒选提问卡)与完整 Escape 优先关闭栈 |
| **P2** | `P2-UI-13` | `F3×D1` | ✅ PASS | 131ms | Compact Rail & Account Popover | 紧凑侧边栏底部轨道(.compact-rail-footer 全部按钮)与 #account-popover 多账号列表/云端弹窗交互 |
| **P2** | `P2-UI-14` | `F3×D1` | ✅ PASS | 178ms | Bot Computer Card & Trace Pills | 右侧 #bot-computer-card 状态展示与执行追踪列表 TraceEventsList(<details class='trace-pill'>)展开 |
| **P3** | `P3-ELEC-02` | `F3×D2` | ✅ PASS | 847ms | Electron Tray & Menu Commands | Electron 托盘 UI(electron/tray.html)实时状态推送/全按钮交互 + 全部 8 项原生菜单指令联动渲染层 |
| **P3** | `P3-RES-01` | `F2×D2` | ✅ PASS | 80ms | Agent Loop Resilience | Agent 死循环重复检测告警(repeatCount>=2)、finishReason='length' 截断工具拦截重试、markInterrupted 与孤立调用清洗 |
| **P3** | `P3-RES-03` | `F2×D2` | ✅ PASS | 32ms | Tool lifecycle hooks | 本机 HTTP 钩子可阻止创建 Bot 并为成功工具提供上下文，事件载荷不含人设 |
| **P3** | `P3-RES-02` | `F2×D2` | ✅ PASS | 8ms | Built-in Tools & Security Headers | web_search(DDG→Bing 回退)、web_fetch 正文抽取、workspace_search / library_manage 及 /api/workspace/file(.html/.svg/download)安全响应头 |
| **P3** | `P3-CHAOS-01` | `F3×D2` | ✅ PASS | 2ms | Security Redteam (SSRF & Traversal) | 安全红队：web_fetch 内网/元数据 SSRF 拦截、URL 空字节 \0、静态目录 .. 穿越与非法截图路径拦截 |
| **P3** | `P3-CHAOS-02` | `F3×D2` | ✅ PASS | 2718ms | Auth Redteam & Vertex Gate | 认证红队：配对码 5 次输错销毁锁定 403、已配对设备吊销即时 401 与非 GCP 伪造 Vertex 强制阻断 |
| **P3** | `P3-CHAOS-03` | `F3×D2` | ✅ PASS | 31ms | Storage Resilience & Body Limits | 存储损坏容错(.ndjson 混入半截非法行跳过不丢数据) + 超大 JSON 请求体拦截返回 413 |
| **P3** | `P3-CHAOS-04` | `F3×D2` | ✅ PASS | 1498ms | WebSocket Reconnect Sync | WebSocket 强制断线自动重连并无损追平断线期间产生的新消息 |
| **P3** | `P3-CHAOS-05` | `F3×D2` | ✅ PASS | 23ms | Bot Computer Provisioner & Updater | Bot 电脑环境探针与一键热更新状态机(probeBotComputerState / buildMacOrbExecutorDeployScript / updateBotComputer) |
