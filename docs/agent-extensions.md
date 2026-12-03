# TwinkleBot 运行时扩展

| 需要实现的行为 | 入口 | 生效时机 |
|---|---|---|
| 为多个 Bot 约定工作方式，或为某个 Bot 添加例外 | 运行时数据目录下的规则文件 | 下一轮构建模型指令时 |
| 执行工具前按名称拒绝，或在执行后提供上下文 | 本机 HTTP 生命周期钩子 | 主 Bot 工具循环中对应的事件 |
| 复用一个需要多个步骤的流程 | 带 YAML 元数据的技能目录 | 索引提供名称和用途，模型按需读取正文 |

## Rules 指令文件

Rules 用自然语言约定 Bot 的行为。TwinkleBot 会把当前作用域的无条件指令加入系统提示词，因此正文计入模型输入。工具权限判断由运行时代码执行，判断本身不消耗模型输入 token。

在 TwinkleBot 的运行时数据目录创建以下文件。共享规则先加载，当前 Bot 的规则随后加载。可从 `list_bots` 取得稳定 Bot ID。

```text
agent-rules/
  AGENTS.md
  .claude/rules/output.md
  bots/<bot-id>/
    AGENTS.md
    .claude/rules/reports.md
```

例如，在票据员的 `AGENTS.md` 写「核对金额时保留原始币种」。模块目录接受直接子级的纯 Markdown，按文件名排序。带 frontmatter 的条件模块会跳过。每份文件最多 16 KiB，每个作用域最多 32 KiB。运行时从上述配置位置发现规则；在任意下载项目里放置规则不会自动改变 Bot 的系统指令。动态 MCP 工具仍以当前连接声明为准。[AGENTS.md](https://agents.md/) · [Claude Code 规则格式](https://code.claude.com/docs/en/memory)

## 技能

在数据目录的 `custom-skills/invoice-check/SKILL.md` 放置下例即可通过技能工具发现。技能名与目录名一致，使用小写字母、数字和单连字符；`description` 写明用途和触发场景。[Agent Skills 规范](https://agentskills.io/specification)

```markdown
---
name: invoice-check
description: Compare invoice totals with a ledger when the user asks to reconcile expenses.
---

Read the supplied invoice and ledger. Group differences by currency and list the source rows.
Use references/currencies.md if the source uses an unfamiliar currency label.
```

用 `custom_skill_manage` 的 `list` 查看索引、`get` 加载正文，以及 `read_resource` 读取包内 `references/`、`assets/` 的 UTF-8 文本（上限 128 KiB）。脚本使用已有的脚本管理工具，技能元数据不会授予额外执行权限。已有扁平技能仍可读取；为兼容旧 Core 回滚，受 Bot 范围限制或被禁用的托管文件保留对应的旧字段。

同一 Bot 从闲聊转入工作时沿用相同的系统指令。普通问候可以直接回答。以创建或修改专职 Bot 为例，技能目录只提供 `builtin/create-bot` 和包内的用途描述。模型按需调用 `custom_skill_manage(action: "get", skill: "builtin/create-bot")`，正文作为工具结果进入对话历史，后续修改可以继续引用。主 Bot 的身份、已启用的技能、记忆或规则发生变化时，下一轮会反映这些变化。

普通网页可以直接操作 DOM。遇到画布、跨域控件或需要人工接管时，模型可读取 `builtin/browser-interaction`。浏览器工具报告验证挑战时，内置钩子会提示当前浏览器的接管方式，并暂停同批后续界面操作。仅发现跨域框架时，钩子提醒模型在目标位于框架内时查阅操作说明。沙盒安装与排障步骤可通过 `app_knowledge` 的 `computers-and-memory` 主题读取。

创建子 Bot 时，角色中只保留持续职责和用户指定的约束，需要马上执行的任务单独交接。开发者在 `src/agent/store-skills/<id>/SKILL.md` 编辑官方商店技能，运行 `npm run skills:sync` 生成兼容旧提示词 OTA 的文件，并同步提示词清单校验和。

## 钩子

运行时支持主工具循环的 `PreToolUse`、`PostToolUse`、`PostToolUseFailure` 本机 HTTP 事件。配置示例、匹配器、超时、事件负载及支持的返回字段见[钩子说明](agent-hooks.md)。协议参考 [Claude Code Hooks](https://code.claude.com/docs/en/hooks)。
