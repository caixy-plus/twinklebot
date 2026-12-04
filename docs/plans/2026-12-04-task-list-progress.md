# Task List Progress Implementation Plan

> 执行时用 `executing-plans` 按下方顺序推进，用复选框记录验收。

**目标**　多步任务首次列出步骤时就准备好进度短语。步骤状态变化后，会话气泡、可展开的任务清单和手机自动化胶囊使用同一份进度。

**架构**　已有分步路由负责选择执行模型。主 Bot 在执行时可以用一个轻量工具声明任务清单及状态。运行时在校验后发布清单，并从当前步骤读取预写短语。已有清单期间省去专用摘要请求。没有清单的会话沿用现有思考气泡。

**技术栈**　TypeScript、React、现有事件回放与 Mobile MCP 投递、Node.js 测试、Chrome E2E。

**需求**　目前一加胶囊会跟随公开进度，但摘要常出现「正在思考推进任务」等泛化句子。普通聊天仍需要即时反馈，复杂任务可以在真正规划时显示「正在规划」，进入具体步骤后应当直接读短语。清单属于一次会话任务，无需单独的任务管理入口。

## 调研和方案取舍

- Claude Code 的 SDK 定义了任务标题、状态及 `activeForm`，客户端可展示并折叠多步清单。官方文档证实了这些接口，视频里的具体版本和每次短语的调度细节无法从接口推出。[Claude Code SDK](https://code.claude.com/docs/en/agent-sdk/typescript#taskcreate) · [Claude Code 任务清单](https://code.claude.com/docs/en/interactive-mode#task-list)
- Gemini CLI 通过 `write_todos` 更新当前步骤和任务清单，并限制同时只有一个进行中的条目。Codex 的 `update_plan` 采用相似结构。[Gemini CLI](https://geminicli.com/docs/tools/todos/) · [Codex 工具定义](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-5.3-codex#update-plan)
- 保留现有前置提示，照顾简单和没有清单的任务。统一显示「正在规划」适合作为已收到待执行清单、尚未进入具体项的状态。收到进行中项后直接采用该项的 `activeForm`。既有路由计划的 `fromStep` / `toStep` 描述模型轮次分配，完成状态由 Bot 在执行后明确报告。
- 胶囊只在手机自动化已经开始的条件下更新。短语描述当前动作，例如「核对应用」「打开抖音」「验证画面」。会话清单可以保留更完整的标题，例如「打开抖音并确认进入首页」。

## 全局约束

- 每份清单 2–8 项，每项有唯一 ID、标题、短语和状态。状态允许 `pending`、`in_progress`、`completed`、`blocked`，最多一个进行中项。
- 清单属于当前单 Bot 回合，用户插话调整目标时允许重列；新用户消息、结束、停止和错误会清除活跃区。没有可用清单时保持现有回退。
- 清单只表达公开状态，沿用已有脱敏。无权控制设备、授权、分派任务或变更路由。手机端继续由实际 Mobile MCP 调用与系统通知权限控制是否显示。
- 普通闲聊保持原有精简工具集和可见状态。关闭智能路由的工作型对话也可用清单。
- 本次通过工具接口描述步骤、状态和短语。后续补充模型行为指令时，按 [AGENTS.md](../../AGENTS.md) 使用 Markdown 模板，并随对应能力加载。

## 审查重点

- 多个进行中项、重号或过长内容会被拒绝，上一份清单继续有效。
- 旧摘要请求晚到时，保持当前清单短语；等待权限等系统状态优先。
- 重新规划、新回合、终止、重新进入会话和历史回放不会复活旧进度。
- 同批提交清单并使用 Mobile MCP 时，第一次胶囊即可读取当前短语；退出时收起。
- 旧事件仍可回放；聊天气泡和可折叠清单在窄屏仍能使用，并保留停止按钮。

## 实施

### Task 1: 清单协议、运行时和手机进度

**文件**　新增 `src/shared/task-progress.ts` 和 `src/agent/task-progress-tool.ts`。修改 `src/agent/loop.ts`、`src/lib/mobile-automation-activity.ts`。测试放在 `test/non-interrupt-and-thinking-summary.test.ts` 和 `test/mobile-automation-activity.test.ts`。

**接口**　`normalizeTaskProgressSteps(value: unknown): TaskProgressStep[] | null`。`task_progress` 事件携带 `steps`。`update_task_list({ steps })` 提交完整快照；`start(device, platform, initialBody?)` 可选择使用当前短语。

- [x] 新增回合回归。主模型按顺序提交两份有效清单，第二份将第一项完成、第二项开始。断言两份事件正确、拒绝含两个进行中项的无效快照、已有清单的模型回合不发起专用摘要请求。
- [x] 运行 `npx tsc -p tsconfig.json && node --test dist-server/test/non-interrupt-and-thinking-summary.test.js dist-server/test/mobile-automation-activity.test.js`，确认新增断言先失败。
- [x] 在完整工作工具集中暴露清单工具，另允许有明确路由规划需求的单 Bot 回合调用。用已存在的事件通道和模型工具结果记录快照，处理权限逻辑保持独立。首个有效清单取消待处理摘要，任务短语由运行时转发。有效的当前短语作为手机任务初始文案。
- [x] 重跑针对性测试，确认全部通过，保留改动于工作区。

### Task 2: 聊天清单和折叠交互

**文件**　修改 `src/web/state/store.ts`、`src/web/services/actions.ts`、`src/web/components/chat/Composer.tsx`、`src/web/styles/04-chat/interactive-cards.css` 和双语词典。补充 `test/e2e/p0-onboarding-and-chat.e2e.ts` 及 E2E 目录映射。

**接口**　客户端通过 `task_progress` 更新单会话的 `liveTaskList`。未结束的清单在聊天输入区的工作行提供展开和收起操作，显示任务状态；关闭或结束时移除这块工作区。

- [x] 为 `P0-CHAT-02` 补充实际浏览器断言。没有清单时沿用原提示；待开始清单显示规划；当前项显示 `activeForm`；展开后都有状态；暂停时显示既有系统状态；结束或切换会话后旧列表不显示。保留原摘要脱敏断言。
- [x] 运行 `npm run build:ts && node scripts/run-e2e.mjs --case=P0-CHAT-02`，确认新增断言先失败。
- [x] 在现有工作区渲染折叠清单。用稳定 ID、真实文本状态和键盘可操作的原生展开控件。沿用现有工作行的停止操作，列表限定高度并允许滚动。
- [x] 重跑 `P0-CHAT-02`，另用窄屏用例检查工作行、清单和停止按钮。执行 `npm test`、Web 类型检查和 `npm run e2e:audit`。复审完整差异，汇报测试和未覆盖平台。

## 验收记录

- 单元测试 787 项通过，1 项需显式启用的测试跳过。Web 类型检查、移动端 Web 打包和 E2E 覆盖审计通过。
- 桌面及手机窄屏 E2E 共通过 8 项。覆盖首次引导、单聊、进度脱敏、清单切换、插话、停止、继续执行及手机自动化通知。单聊用例单独筛选时曾在初始化界面超时，包含两项首次引导用例后通过。
- 本轮手机胶囊的短语投递通过自动化测试验证，仍待安装到真机验证系统展示。
