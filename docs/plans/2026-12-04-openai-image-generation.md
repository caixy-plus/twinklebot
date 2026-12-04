# OpenAI 图片生成实施计划

> 按任务执行并记录失败与通过的回归测试。

**目标**　让 TwinkleBot 通过 OpenAI API Key 生成和编辑图片，并准确提示 ChatGPT 授权的能力范围。

**架构**　沿用生图模型路由、图片工具和文件交付链路。供应商适配器通过 Images API 处理纯文本和参考图请求。模型配置区区分 API Key 和当前的 ChatGPT 授权。

**技术栈**　Node.js 22、TypeScript、React、原生 fetch 和 FormData。

**依据**　[OpenAI Images API](https://developers.openai.com/api/docs/guides/image-generation) · [ChatGPT 授权能力范围](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)

## 范围与验收

- 提供 Flare 和 Sunburst 的 GPT Image 2.6 模型预设。刷新官方 OpenAI 模型时，将发现的图像模型归入生图区。
- 用户通过 API Key 配置供生图路由选择。ChatGPT 授权模式显示说明，并排除历史残留的生图配置。
- 文生图调用 `/images/generations`。提供参考图时通过 `/images/edits` 提交图片和提示词。上传前校验实际文件路径和文件头，参考图须为工作区内小于 50 MB 的 PNG、JPEG 或 WebP。
- 本轮的 OpenAI 生图费用以 OpenAI API 账单为准。图片和文本的独立费率留待账单模块支持。
- 权限、配额和临时故障沿用已有错误分类。内容策略拦截直达用户，停止自动降级。
- Codex OAuth 调研结论单独保留。TwinkleBot 现阶段可使用其现有的第三方 ChatGPT 登录接口和官方 API Key。

### Task 1 模型发现与授权界面

- [x] 在 `test/provider-settings-api.test.ts` 测试官方模型发现返回对话与图片两组模型，测试 OAuth 历史字段在配置归一化后清除。先观察失败。
- [x] 在 `src/shared` 放置前后端共用的 OpenAI 生图预设，在 `src/agent/providers/registry.ts` 接入预设与发现。在 `src/web/components/modals/SettingsModal.tsx` 和双语文案中补足授权说明。
- [x] 运行供应商配置测试，在浏览器验证两种授权方式下的设置状态。

### Task 2 生成、编辑和策略错误

- [x] 在 `test/provider-settings-api.test.ts` 用模拟上游验证带参考图时传输实际文件和提示词。在 `test/image-generation.test.ts` 验证内容策略拦截直接返回，且没有 SVG 调用。先观察失败。
- [x] 在 `src/agent/providers/openai-compat-driver.ts` 扩展现有生图方法。在 `src/agent/image-fallback.ts` 区分内容策略拦截和普通服务故障。
- [x] 扩展现有 E2E 的生图用例与目录说明，覆盖 OpenAI 配置后从应用入口出图，再跑相关 E2E、类型检查和完整单元测试。
- [ ] 在可用的项目 API 授权下做一次真实出图验收，记录授权、返回格式和额度情况。缺少可用 API Key 时记录这项验证的具体边界。

真实出图验收待有可用的 OpenAI API Key 后运行。本地端到端测试使用模拟上游，浏览器已核对两种授权模式。
