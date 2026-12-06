# TwinkleBot 分级 E2E 测试与缺陷诊断报告

- **生成时间**: `2026-12-06 18:46:15`
- **Git 提交**: `codex/chat-scroll-ota` @ `b622b9c`
- **执行范围**: `affected+p0`
- **用例目录基线**: 共登记 `16` 套件 / `135` 项原子用例（本轮实测 `35` 项，总耗时 `20.4s`）
- **报告类型**: 归档快照（docs/e2e-reports，已剥离本机临时截图路径依赖）

---

## 一、执行总览仪表盘

| 优先级 | 总用例数 | ✅ PASS | 🐞 BUG | 💡 UX_DESIGN | ⏭️ ENV_SKIP |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **P0** | **21** | 21 | 0 | 0 | 0 |
| **P1** | **0** | 0 | 0 | 0 | 0 |
| **P2** | **14** | 14 | 0 | 0 | 0 |
| **P3** | **0** | 0 | 0 | 0 | 0 |
| **合计** | **35** | **35** | **0** | **0** | **0** |

### 套件分项汇总

| 套件 | 级别 | 总数 | ✅ | 🐞 | 💡 | ⏭️ | 耗时 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `p0-onboarding-and-chat` | **P0** | 10 | 10 | 0 | 0 | 0 | 6.6s |
| `p0-security-multibot-and-pairing` | **P0** | 11 | 11 | 0 | 0 | 0 | 6.9s |
| `p2-micro-ui-markdown-and-shortcuts` | **P2** | 14 | 14 | 0 | 0 | 0 | 7.0s |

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
| **P0** | `P0-ONB-01` | `F1×D1` | ✅ PASS | 472ms | Onboarding / Session Bootstrap | 空工作台自动初始化唯一置顶管理员 Bot Twinkle 并弹出首屏引导遮罩 |
| **P0** | `P0-ONB-02` | `F1×D2` | ✅ PASS | 233ms | Onboarding / Providers | 引导页 4 类供应商预设切换、去重联动 3 档、测速(败/胜)与提交脱敏落盘 |
| **P0** | `P0-GEM-01` | `F1×D2` | ✅ PASS | 67ms | Gemini Driver | 原生 Gemini Interactions API 驱动链路：thought_tokens 计费与 invalid thought signature 自动剥离重试 |
| **P0** | `P0-CHAT-01` | `F1×D2` | ✅ PASS | 3516ms | Chat / Composer | 单聊收发(Enter 发送 / Shift+Enter 换行)、自动改名、流式单气泡与状态徽章流转 |
| **P0** | `P0-CHAT-02` | `F1×D2` | ✅ PASS | 411ms | Thinking Summarizer | 单行进度脱敏、任务清单展开、步骤切换与权限等待优先 |
| **P0** | `P0-CHAT-03` | `F1×D2` | ✅ PASS | 371ms | Agent Loop / Live Steering | 运行中 Live Steering 非打断插话：并行多 tool_call 中途插话自动补齐配对并续答 |
| **P0** | `P0-CHAT-04` | `F1×D1` | ✅ PASS | 547ms | Stop Detector / Control | 显式停止按钮 + 自然语言停止词('停下'/'stop')中止 vs 正常指令('stop nginx')区分 |
| **P0** | `P0-RELOAD-01` | `F1×D1` | ✅ PASS | 584ms | Session Persistence / Reload Recovery | F5 整页刷新后挂起审批态(awaiting_approval)无损恢复与错误提示跨端持久化同步关闭 |
| **P0** | `P0-CHAT-05` | `F1×D2` | ✅ PASS | 398ms | Agent Loop / Max Steps Continue | 单轮最大步数上限暂停(.max-steps-card)、尾步提醒、历史封口与点击「继续执行」无缝接续 |
| **P0** | `P0-CRYPTO-01` | `F1×D1` | ✅ PASS | 4ms | Local Crypto & Capabilities | 本地 AES-256-GCM 静态加密落盘、明文自动迁移、篡改容错与 8 项 backend apiCapabilities 宣告 |
| **P0** | `P0-SEC-01` | `F1×D1` | ✅ PASS | 8ms | Policy / Static Guard | 硬编码安全禁区强制拦截：.ssh / .env / *auth*.json / accounts / vault / .aws / .gnupg / devices.json / Keychain dump |
| **P0** | `P0-SEC-02` | `F1×D1` | ✅ PASS | 800ms | Interactive Approval | ApprovalCard 审批闭环：单次允许、暂不允许与 Escape 快捷键拒绝 |
| **P0** | `P0-SEC-03` | `F1×D1` | ✅ PASS | 3027ms | Policy AllowRules | ApprovalCard 始终允许持久化 allowRules 与 risk=high 不可绕过保护 |
| **P0** | `P0-SEC-04` | `F1×D2` | ✅ PASS | 761ms | Credential Secret Ref & Vault Secret | CredentialCard + vault-secret-v1 全链路零泄漏：AES加密落盘、/reveal、vault_manage(get_secret)、browser_type 与 OS type_text 注入及跳过/OTP |
| **P0** | `P0-SEC-05` | `F1×D1` | ✅ PASS | 3ms | Dual-Computer Policy Matrix | 双电脑权限策略矩阵(PI-010/011)：宿主机 always/ask/off、只读放行、高危命令确认、沙盒 full vs restricted 与跨 Bot 工作区确认 |
| **P0** | `P0-BOT-01` | `F1×D1` | ✅ PASS | 1006ms | Bot Lifecycle | 新建单聊 Bot(语义头像自动匹配)、右键克隆、清空历史与删除清理私有目录 |
| **P0** | `P0-BOT-02` | `F1×D1` | ✅ PASS | 51ms | Admin Bot Guard | 管理员 Bot 固顶与禁删双重保护(UI隐藏删除 + API 403/400) |
| **P0** | `P0-BOT-03` | `F1×D1` | ✅ PASS | 3ms | Workspace Isolation | 单 Bot 私有工作区目录隔离：跨 Bot 文件读取 403 与资料库隔离 |
| **P0** | `P0-BOT-04` | `F1×D2` | ✅ PASS | 494ms | Group Chat / Mention | 多选拉群、#mention-popover @Bot 自动补全点名路由与群聊发言者头部渲染 |
| **P0** | `P0-PAIR-01` | `F1×D2` | ✅ PASS | 168ms | LAN Device Auth & Pairing | 真实非回环局域网 IPv4 401 鉴权拦截 + 双标签 6 位配对码握手换取 deviceToken |
| **P0** | `P0-MEM-01` | `F1×D2` | ✅ PASS | 566ms | Auto & Explicit Memory System | 自动与显式双路径记忆系统(PI-016)：显式「记住」直存、自动触发静默落库(零推荐卡片)、异步快模型提炼去重/防密钥与兼容 /resolve 校验 |
| **P2** | `P2-UI-01` | `F3×D1` | ✅ PASS | 143ms | Avatar Editor / Preset | 右侧头像编辑器：13形状×11颜色切换、恢复默认与名称输入框回车保存 |
| **P2** | `P2-UI-02` | `F3×D2` | ✅ PASS | 3601ms | Avatar Editor / AI & Upload | 右侧头像编辑器：AI 生成头像(含 SVG 降级)与本地上传大图 Canvas 裁剪 128×128 PNG |
| **P2** | `P2-UI-03` | `F3×D1` | ✅ PASS | 595ms | Sidebar Badges & Header Share | 侧边栏微状态：未读蓝点累加/切入清零(touch:false)+.unread-divider 分割线、清空历史(.empty-state)与顶部分享克隆 |
| **P2** | `P2-UI-04` | `F3×D1` | ✅ PASS | 168ms | MarkdownRenderer | Markdown 全语法细节与安全：H1~H6/引用/嵌套列表(.msg-sublist)/有序起始/删除线/分隔线/复选框/snake_case 保护与 javascript: 拦截 |
| **P2** | `P2-UI-05` | `F3×D1` | ✅ PASS | 197ms | Markdown Code & Table Copy | 代码块一键复制与 GFM 表格行数徽章 + 复制 TSV 到剪贴板 |
| **P2** | `P2-UI-06` | `F3×D1` | ✅ PASS | 308ms | MarkupPreviewCard Micro | HTML/SVG 预览卡全套微交互：浅色/透明格/深色三态底色循环、刷新、复制源码与切源码视图 |
| **P2** | `P2-UI-07` | `F3×D1` | ✅ PASS | 38ms | Library & Lightbox | 右侧资料库 all/media/file 全筛选、超 5 项展开/收起(#library-expand-btn)与真实大图灯箱(#image-lightbox-modal)开关 |
| **P2** | `P2-UI-08` | `F3×D1` | ✅ PASS | 7ms | useChatScrollPin | 长对话上滚脱离底部浮现「回到底部」(#scroll-bottom-btn)点击平滑吸底 |
| **P2** | `P2-UI-09` | `F3×D1` | ✅ PASS | 129ms | Composer IME & Size Guard | 中文 IME compositionend 50ms 窗口按 Enter 防误发 + 上传 >10MB 文件拦截弹 Toast |
| **P2** | `P2-UI-10` | `F3×D1` | ✅ PASS | 819ms | Splitters & Responsive Collapse | 左右双分栏拖拽调宽(#left-splitter & #right-splitter 边界限制) + 窄屏 <920px 折叠检查器与 <720px 自动紧凑侧栏恢复 |
| **P2** | `P2-UI-11` | `F3×D1` | ✅ PASS | 190ms | Search Palette & Help Dialog | ⌘K 全局搜索命令面板(快捷键呼出 + GET /api/search + 点击 Bot/消息结果跳转)与快捷键帮助弹窗(#shortcuts-help-dialog) |
| **P2** | `P2-UI-12` | `F3×D1` | ✅ PASS | 449ms | useGlobalShortcuts | 全局快捷键(⌘, / ⌘\ / ⌘I / 无焦点 1~6 & A~F 秒选提问卡)与完整 Escape 优先关闭栈 |
| **P2** | `P2-UI-13` | `F3×D1` | ✅ PASS | 132ms | Compact Rail & Account Popover | 紧凑侧边栏底部轨道(.compact-rail-footer 全部按钮)与 #account-popover 多账号列表/云端弹窗交互 |
| **P2** | `P2-UI-14` | `F3×D1` | ✅ PASS | 179ms | Bot Computer Card & Trace Pills | 右侧 #bot-computer-card 状态展示与执行追踪列表 TraceEventsList(<details class='trace-pill'>)展开 |

## 五、OTA 发布验证

- Chrome 深浅主题下均确认聊天滚动条轨道始终透明，小滑块在滚动时显示并在停下后淡出。
- GitHub 构建和 OTA 发布均通过。[构建](https://github.com/caixy-plus/twinklebot/actions/runs/47640094962) · [发布](https://github.com/caixy-plus/twinklebot/actions/runs/47640124018)
- 主仓库和镜像的更新频道均指向 `ota-20261206.1045.94`，四个更新包的 SHA-256 校验值与发布清单一致。[OTA 发布](https://github.com/caixy-plus/twinklebot/releases/tag/ota-20261206.1045.94)
- v1.1.3 安装包刷新任务已启动。[安装包刷新](https://github.com/caixy-plus/twinklebot/actions/runs/47640190566)
