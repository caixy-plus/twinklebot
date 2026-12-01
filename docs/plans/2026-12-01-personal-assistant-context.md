# TwinkleBot 个人助理上下文管理与多供应商前缀缓存实施计划

> 执行时使用 `executing-plans` 技能，按复选框推进。已勾选的步骤有离线验证；含真实服务观测的步骤保留待测。

**目标**　让对标 Grokbot 的个人助理在长对话、隔天恢复和模型切换后准确续办事项，并分别验证 DeepSeek、OpenAI 和 Gemini 路由的续办成本。

**架构**　沿用现有历史裁剪、增量摘要、模型路由和 usage 上报。分别验证会话内工作状态、跨会话持久记录、服务端前缀缓存。先建立正确性基线，再比较缓存策略。

**技术栈**　Node.js 22.13+、TypeScript、Node test runner。需求依据为[项目定位](../../AGENTS.md)及本计划的个人助理场景；上游基线固定为 [dsh-v0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.2-rc.5)。

## 当前交付与复现实验

本轮按用户选择完成离线实现与验证。DeepSeek 原模型前缀摘要保留在实验脚本内，生产摘要仍按 transcript 路径执行。输出预留采用最多 4,096 token、且不超过窗口 10% 的本地估算；它与供应商实际接受的输出上限可能不同。真实模型是否保住全部语义、跨日缓存是否命中、每个成功任务的实际费用，需要在线样本回答。

离线验收：类型检查、构建、全量测试通过（616 项通过，默认关闭的 Chrome E2E 一项跳过），E2E 目录六维静态审计通过。已覆盖邮件发送后连续四次读取文件、强制压缩、重新打开会话，模拟 SMTP 仅收到一次投递；已覆盖 8k 目标模型对不可拆分超长输入的本地拒绝，以及可压缩输入在服务端报错后恢复。

在仓库根目录构建后可预览实验规模，以下预览均不调用供应商。

```sh
npm run build:ts
node scripts/bench-deepseek-context.mjs
node scripts/bench-deepseek-context.mjs --openai --protocol responses
node scripts/bench-deepseek-context.mjs --openai --protocol chat-completions
node scripts/bench-deepseek-context.mjs --help
```

DeepSeek 默认每个场景五组，共 45 个试验、135 次计划请求，失败回退另计。OpenAI 每种协议默认 20 次计划请求。未来真实实验需显式传入模型及当次费率并启用 live；隔天组使用原状态文件等待满 24 小时再续跑。Gemini 原生 Interactions 与 Google 兼容网关已分别通过本地请求验证；未测线上服务与真实缓存收益。

## 约束与评审重点

保留当前会话语言、用户授权范围、工具调用与返回的配对关系。使用合成邮件、图片和日程做回放。遵守既有权限测试约定。五个重点用例分别为日期被更正、一次性要求被泛化、旧提醒仍触发、目标模型首次请求溢出、服务端未返回缓存指标。前两项在任务一验证，其余分别在任务二、三、四验证。

## 设计决策：在现有协议驱动上组合策略模式

**默认行为**沿用当前已验证的请求构造、fast 模型摘要、协议原生历史回放与 usage 解析。每项优化独立选择；同一条路由可以使用专用缓存键，同时继续用默认摘要。协议必需的签名、调用 ID 和工具结果配对由对应驱动负责，即使关闭缓存优化也必须有效。

**选择位置**　复用 `src/agent/providers/registry.ts` 的驱动工厂。当前 Gemini / Vertex 使用 Interactions，OpenAI 的 ChatGPT OAuth 使用 Responses，API key 版 OpenAI、DeepSeek 与通用兼容服务使用 Chat Completions。工厂提供确认过的协议与端点身份，调用前以实际选定的模型解析策略。跨模型重试、摘要调用和 fallback 都按各自目的路由重新解析；Agent 循环只消费摘要决策，协议字段只在驱动序列化时写入。

**最小接口**　在 `src/agent/providers/context-policy.ts` 定义纯函数 `resolveContextPolicy(route: ContextRoute): ContextPolicy`。路由携带已规范化的供应商类型、实际端点、驱动协议和模型 ID，无需密钥。首批可选行为用两个有类型的字段表达：

| 行为 | 所有路由的默认值 | 已验证路由的覆盖 |
|---|---|---|
| `summaryMode` | `transcript`，使用任务四的 A | `replay-prefix`，只对通过任务四验收的 DeepSeek 路由启用 B |
| `promptCacheKey` | `omit`，沿用原请求 | `session`，只对任务六验证支持的 OpenAI 协议和端点启用 |

解析顺序为“默认策略 → 已验证的供应商、端点和协议覆盖 → 该路由的精确模型例外”，逐字段覆盖。内置策略使用只读对象和一个解析函数；出现实际差异时再加覆盖。端点用解析后的 URL 对照已配置的官方端点或明确支持的网关；自定义地址即使使用官方模型同名别名，也沿用默认优化。对于前述 Gemini 签名与不同协议的 usage，直接复用各驱动现有实现。将来只有同一协议里出现不同回放行为时，才给该驱动增加对应策略。

**失败语义**　能力未声明时，首次请求直接走默认策略。服务端明确拒绝可选缓存字段、且请求尚未产生可见输出时，可在同一路由去掉该字段重试一次。取消、鉴权失败及已产生输出的流错误继续使用现有错误处理。摘要失败复用现有回退，保持总尝试次数有界。任何回退都保留工具调用记录和已完成的外部动作。

- [x] 在任务四、六引入首个专用行为时一起实现解析函数。先在 `test/llm-providers.test.ts` 写表驱动用例，覆盖官方 OpenAI 与同模型名的自建网关、同供应商不同协议、只有单项覆盖、未知路由以及切换目的路由。检查解析结果及最终请求体，默认请求与现有基线一致。
- [x] 用模拟 provider 验证拒绝可选字段时两次请求只差该字段；401、取消或已开始返回内容时，策略层额外尝试次数为零。对 Gemini 额外验证默认缓存策略下签名仍随对应调用回放。运行 `npm run build:ts && node --test dist-server/test/llm-providers.test.js dist-server/test/context-compression-and-clear.test.js`。

## 一、建立可恢复的个人助理摘要

- [x] 在 `test/context-compression-and-clear.test.ts` 加入跨两次压缩的会话夹具。第一轮要求周五发材料，随后改到下周一、收件人改为小林、要求先看草稿；另加“仅这封用英文”。以固定日期和 Asia/Shanghai 为基准。覆盖模型摘要成功和超时走确定性回退两条路径。
- [x] 在 `src/agent/loop.ts` 的摘要指令中保留当前任务、最新更正、已完成动作及结果、仍待确认动作、人物、绝对日期和时区、有明确作用范围的偏好。保留原有的文件和工具引用。检查 `src/agent/context.ts` 的 transcript 构造是否在送入摘要前截掉更正；仅对失败用例修改相应阶段。
- [ ] 用可捕获请求的模拟模型验证更正进入摘要输入、下一次请求保留最新状态、摘要过程未执行工具。另用任务四的真实模型回放盲评输出，逐项核对日期、对象、授权和语言适用范围。模拟模型只能验证传递链路。
- [x] 运行 `npm run build:ts && node --test dist-server/test/context-compression-and-clear.test.js dist-server/test/context.test.js`；原有断言及新增用例均通过。

## 二、分别验收对话恢复、提醒和长期偏好

- [x] 在 `test/scheduler-cron.test.ts` 用临时 store 和固定时钟建立提醒、改期、重新加载；验证旧触发点零次、新触发点一次。同一会话恢复时对照摘要里的日期与持久提醒的实际日期。
- [x] 在 `test/memory-governance.test.ts` 模拟另开会话，从同一用户已有的授权记忆恢复长期偏好；验证“仅这封用英文”未升级为长期设置。区分正在起草和已经发送，重载后不得重复执行。复用既有发送工具的模拟端记录调用次数。
- [x] 若失败，沿现有提醒更新或记忆写入路径修复；避免让摘要生成器承担日程写入或外部动作。运行 `npm run build:ts && node --test dist-server/test/scheduler-cron.test.js dist-server/test/memory-governance.test.js dist-server/test/policy-invariants.test.js`。

## 三、验证大窗口切小窗口及失败恢复

- [x] 在 `test/context-compression-and-clear.test.ts` 中构造两个可记录请求的假 provider。源模型能接收完整历史，目的模型仅能接收压缩后的历史。分别模拟主动切换、fallback、目的模型首次返回窗口超限、摘要失败或没有缩短。
- [x] 在 `src/agent/loop.ts` 复用现有强制压缩和裁剪。按目的模型容量扣除系统、工具和请求输出预留；成本阈值仍取用户配置。摘要候选需能接受待摘要输入，首选已有可用路由；超限后只有输入缩短才重放。用测试固定重试上界，并验证本轮最新输入和未处理事项仍可恢复。
- [x] 运行 `npm run build:ts && node --test dist-server/test/context-compression-and-clear.test.js dist-server/test/v2-tier-routing.test.js`。检查失败样本的请求序列，确认无相同超限请求循环、无重复工具执行。

## 四、做可归因的 DeepSeek 缓存实验

- [x] 以 `src/agent/providers/openai-compat-driver.ts`、`src/agent/pricing.ts` 和 `test/provider-billing.test.ts` 核对口径。Chat Completions 报告 hit/miss 时，汇总命中率为 Σhit / Σ(hit + miss)。将真实零命中和缓存字段缺失分开，缺失记未知。按实际路由模型及当次费率计费，避免把 cached input 重复计费。
- [x] 建立独立实验入口 `scripts/bench-deepseek-context.mjs`。比较 A（当前 fast 模型＋结构化 transcript）与 B（在当前 DeepSeek 路由重放原系统、原工具和配对完整的待摘要前缀，仅在尾部追加同一份个人助理摘要指令）。保持工具定义用于缓存对齐，实验只消费摘要文本，禁止分派摘要响应里的工具调用。超时或空摘要回退 A。先以请求快照测试 B 和主请求在选定边界前的实际序列化内容一致。
- [ ] 三组样本分别覆盖同日邮件处理、隔天恢复、连续浏览器截图。每组每策略至少五对同源合成样本作探索性对比。各臂在前缀起点使用独立等长实验标识以隔离缓存，各自先跑同样的主对话预热；交换 A/B 执行顺序。隔天样本记录真实间隔；仅修改本地时钟不能模拟服务端缓存过期。
- [ ] 分别记录预热、摘要、恢复首请求及整项任务的 hit/miss、输出 token、模型、费用、首 token 延迟、总耗时、超时/回退次数和任务一的正确性评分。比较每次成功完成的总成本，并单列失败成本。用“相同原模型＋平铺 transcript”作为诊断对照，区分模型价差和前缀重用。
- [ ] 先用 `npm run build:ts && node --test dist-server/test/provider-billing.test.js dist-server/test/llm-providers.test.js` 验证离线口径。真实调用单独运行，记录模型、接口和运行日期。只有关键事实和授权检查全部通过、成对样本显示整项任务成本下降且延迟在产品可接受范围内，才提议对受益场景启用 B。结果不稳定则扩大样本并保留原策略。

## 五、按实验定位前缀失效点

- [x] 在 `test/llm-providers.test.ts` 捕获实际发出的两轮请求，在本地比较系统段、工具 schema 顺序、历史消息和图片引用的第一个差异。覆盖同轮连续操作、跨午夜、时区变更、增加/移除工具及重新加载截图。报告仅记录段名、位置、计数和耗时。
- [x] 从 `src/agent/prompt.ts` 与 `src/agent/loop.ts` 的现有系统提示冻结逻辑出发。如确认时间戳破坏前缀，将有时效的事实追加到当前输入；跨午夜和时区切换后必须使用正确日期。工具撤权立即生效。原生 Messages 的工具增量只在对应协议和模型能力得到验证后单独接入。
- [ ] 如首次差异出现在截图，用同一尺寸及内容的合成截图对比重编码、引用变化和旧图替换。先验证恢复后仍能定位当前画面，再比较图片 token 和命中差；用视觉能力匹配的模型执行。
- [ ] 逐项仅改变一个变量，复跑任务四并保留前后对照。合并前运行 `npm run typecheck && npm run build:ts && npm test`。按变更是否引入用户可见行为同步现有 E2E 目录；发布验证另按仓库规则执行。

## RC 源码证据与迁移边界

| 机制 | RC 的行为与适用条件 |
|---|---|
| 稳定系统前缀 | 固定指令和可变 persona 后缀有明确顺序。渲染相同时保留已有系统节点；支持会话内系统更新的模型可以把变化追加到历史中。普通兼容接口优先采用稳定排序与尾部事实注入。[系统提示](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/core/system-prompt/README.md#kv-cache-effect) |
| 时间更新 | 时间插件把带时区的快照追加为当前消息，默认两次注入至少相隔十分钟。个人提醒需要独立验证跨日和用户切换时区的准确性。[时间插件](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/context/time-context/src/index.ts#L199-L244) |
| 工具集变动 | RC 内置 deepseek-flash 声明系统更新 in-history、工具更新 addition-only。已有工具集上的新增可以增量表达；删除或从空集首次新增会重建基线。目录中的 deepseek-v4-pro 未声明同样能力。[模型目录](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/llm/llm-deepseek/src/models.ts) · [工具投影约定](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/llm/llm/README.md) |
| 摘要和历史裁剪 | 摘要沿用原前缀、末尾追加指令；写回摘要或裁剪旧工具输出后，后续请求从首个变化处失去原前缀对齐。摘要路由依次选择显式配置、最近请求头、agent 配置。compact 请求头只能证明请求被标识。[摘要器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/compaction/compaction-basic/src/summarizer.ts#L121-L163) · [适配器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/llm/llm-deepseek/src/adapter.ts#L138-L153) |
| 派生子任务 | fork 型子智能体继承历史，相同模型和 provider 下可复用相同前缀。父任务标识及子任务指示追加在继承内容之后。只适用于本来就应共享这段上下文的任务。[fork 实现说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/subagent/subagent-fork-in-process/README.md#kv-cache-effect) |
| 实际命中 | 上游 E2E 先测预热所得的可复用 token，再比较追加系统更新和重写头部的实际 cacheReadTokens。官方服务按已持久化的前缀单元尽力匹配，次日恢复仍要重新测量。[RC 对照测试](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/llm/llm-deepseek/tests/runtime.e2e.ts#L400-L441) · [DeepSeek 官方缓存说明](https://api-docs.deepseek.com/guides/kv_cache/) |

## 六、按 OpenAI 和 Gemini 协议验证可迁移的优化

RC 通过 `llm-pi-ai` 接入这两家。dsh 把会话 ID、路由配置的缓存保留策略和传输方式交给 SDK；最终的请求字段由锁定的 pi-ai 1.3.0 及仓库补丁决定。以下按实际协议归因。[RC 适配器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/llm/llm-pi-ai/src/adapter.ts#L473-L485) · [依赖锁](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/pnpm-lock.yaml#L14)

| 路径 | 核实到的行为 | 对个人助理的价值与限制 |
|---|---|---|
| OpenAI Responses 与 Chat Completions | pi-ai 在适用路由把会话 ID 映射为稳定的 `prompt_cache_key`。Chat Completions 对官方地址或声明支持长保留的特定配置发送；Responses 有独立的兼容分支。请求长保留时按能力选择字段，例如支持传统长保留的路由可发 `24h`。 | 同一会话连续处理邮件可测试稳定 key 的增益。key 不能修复已变化的提示前缀，长保留参数也不能证明次日一定命中。第三方兼容网关需单测。[Responses 请求](https://unpkg.com/@earendil-works/pi-ai@1.3.0/dist/api/openai-responses.js) · [Chat Completions 请求](https://unpkg.com/@earendil-works/pi-ai@1.3.0/dist/api/openai-completions.js) |
| OpenAI Codex Responses 的 WebSocket 续接 | SDK 比较请求配置和输入历史；当前输入以前一次请求及其输出为完整前缀、连接上有可用响应 ID 时，仅发送增量输入和 `previous_response_id`。条件失效则发完整请求。 | 长会话可少上传历史。这是传输优化，计费收益仍取决于实际 cached tokens。现有 HTTP Responses 驱动应独立评估，不直接套用连接态续接。[锁定版 Codex 传输](https://unpkg.com/@earendil-works/pi-ai@1.3.0/dist/api/openai-codex-responses.js) |
| Gemini 原生与 OpenAI 兼容入口 | RC 原生 Gemini 测试检查工具调用的 `thoughtSignature` 在下一轮随原调用回放。对 Gemini 的 Chat Completions 网关，dsh 另有补丁，从流式工具调用读取 `extra_content.google.thought_signature`，再随对应调用发回。同模型恢复时保留可用原生状态；跨路由降级时对请求副本做转换。 | 直接收益是查日程、拟邮件等多步操作可以继续，避免因丢失签名导致请求失败。签名本身不能证明缓存命中。TwinkleBot 已有 Gemini 原生签名处理，应补协议回归。[原生往返测试](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/llm/llm-pi-ai/tests/gemini-protocol.spec.ts#L53-L85) · [dsh 网关补丁](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/patches/%40earendil-works__pi-ai%401.3.0.patch#L38-L75) |
| Gemini / Vertex 缓存计量 | 锁定 SDK 从 `cachedContentTokenCount` 取缓存读取量，从 prompt 总量扣除该值后报告普通输入量。核查 dsh 适配器及这两个 SDK 请求构造入口时，未发现显式创建、续期或绑定 Gemini cached content 资源的流程。 | 可以复用前缀稳定性实验和账单校验。TwinkleBot 继续使用 Interactions API 的 `total_cached_tokens`，按本地接口语义计算普通与缓存输入。[Google 请求与计量](https://unpkg.com/@earendil-works/pi-ai@1.3.0/dist/api/google-generative-ai.js) · [Vertex 对应实现](https://unpkg.com/@earendil-works/pi-ai@1.3.0/dist/api/google-vertex.js) |

### 执行与验收

- [ ] **OpenAI 缓存键。** 在 `test/llm-providers.test.ts` 捕获同一合成会话的两个请求和另一会话的一个请求。对可用的官方路由验证同会话 key 稳定、跨会话区分；普通兼容网关保持已有请求格式。实现入口为 `src/agent/providers/openai-responses-driver.ts` 与 `openai-compat-driver.ts`。仅在相应协议与模型支持时试验长保留。沿用任务四预热及独立实验标识，对比带 key 与无 key 的实际缓存读取、首 token 延迟和整项费用。Codex WebSocket 仅在实际选择该传输时另测上传字节。
- [x] **Gemini 签名回归。** 在 `test/llm-providers.test.ts` 加入“查日程→取得工具结果→起草回复”的请求快照。对 `src/agent/providers/gemini-driver.ts` 验证 Interactions 签名、调用顺序与结果配对；再跑 Gemini→其他模型→原模型，检查持久历史保留。仅对明确配置为 Gemini 兼容网关的路由，在 `openai-compat-driver.ts` 测试流式签名与调用 ID 的对应，并覆盖并行调用。验收为任务成功、零重复外部动作。
- [ ] **对齐账单口径。** 给 Responses、Chat Completions、Gemini Interactions 分别构造总输入 1,000、其中缓存 600 的等价原始 usage，核对计费只收 400 普通输入加 600 缓存输入；字段名和含义以各自驱动为准。额外覆盖显示零和字段缺失。运行 `npm run build:ts && node --test dist-server/test/llm-providers.test.js dist-server/test/provider-billing.test.js`。真实 A/B 只在同协议、同模型内比较，分别报告正确性、缓存收益与传输节省。

## 七、同模型升思考档与前缀缓存

TwinkleBot 已按协议校准实际发送的思考档位。本地验证固定模型、系统指令、工具和合成输入，只修改思考档位。缓存命中看上游返回的计数，路由界面里的档位只代表应用请求。

| 路径 | 请求与缓存观察 | 可执行的优化 |
| --- | --- | --- |
| OpenAI Responses / GPT-6 | 本机 ChatGPT OAuth 的 GPT-6.2 Sol 已接受顶层低档、高档。约 7.7k token 的同档对照和切档均报告零命中，单样本无法判断改档影响。加入 `configuration_update` 的请求返回 400，当前未确认该认证路径接受此能力。 | 官方支持的 Responses 模型可保持顶层档位不变，并把更新附到历史。先用 API Key 路径独立验证能力。若启用，按供应商、认证、端点、协议和模型隔离，在历史里保留更新的原始位置。编辑、分叉或压缩后重新建立锚点，避免旧更新错配。 |
| DeepSeek 官方 Chat Completions | 显式发送 `low/high/max`。应用中档和高档都对应 `high`，应用极高档对应 `max`。Flash 小样本中，低档复测命中 7,552 / 7,770，切高档后命中 0 / 7,770。 | 让常规连续步骤尽量使用相同的实际档位，确实需要更深推理时再升档。保持回放消息、工具声明顺序和历史 `reasoning_content`。按低到高、高到低各做多组对照，再决定是否在路由层调整档位滞回。 |
| Gemini 4 原生 Interactions | Google 把 `thinking_level` 放在序列化前缀开头，改档会失去原档的匹配。Argon、Carbon 的最高合法档位为 `high`，Hydrogen、Neon 支持 `xhigh`。本机 Gemini 停用，已验证离线请求参数与缓存用量字段。 | 等效档位使用同一请求配置。保持同档的工具、系统指令与签名；继续使用 `store: false` 的隐式缓存。开启 Gemini 后，用超过 4,096 token 的合成前缀测同档与跨档，并查看 `usage.total_cached_tokens`。 |

OpenAI 诊断看 `usage.input_tokens_details.cached_tokens`，DeepSeek 看 `usage.prompt_cache_hit_tokens`。缓存命中之外，记录首 token 延迟、总费用和任务正确率。所有档位对照固定输出上限，同档对照先确认能命中，再归因跨档差异。

当前 OpenAI API Key 入口使用 Chat Completions。将 GPT-6 API Key 路由导向 Responses 前，先验证工具调用、同档命中和历史回放，再分别验收 OAuth 和 API Key 的协议能力；仅对明确支持的路由启用配置更新。

官方资料 [OpenAI 思考档位与配置更新](https://developers.openai.com/api/docs/guides/reasoning) · [DeepSeek 磁盘上下文缓存](https://api-docs.deepseek.com/guides/kv_cache/) · [DeepSeek 思考模式](https://api-docs.deepseek.com/guides/thinking_mode/) · [Gemini 缓存前缀规则](https://ai.google.dev/gemini-api/docs/caching) · [Gemini 思考档位](https://ai.google.dev/gemini-api/docs/thinking)
