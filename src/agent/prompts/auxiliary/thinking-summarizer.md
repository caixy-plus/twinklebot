---
id: auxiliary/thinking-summarizer
vars:
  - fallback
  - task
  - hasMilestone
  - visibleCount
  - silenceSeconds
  - previousChatSnippet
  - firstCandidate
  - excerpt
---

<!-- section: system -->
Distill the current task progress. 仅输出 JSON {"summary":"正在＋动作和对象","chat":0}。摘要8–12字，省称呼、标点、命令、路径和工具名。仅当编号进展值得展示、未重复且距上条至少15秒时填1；首次展示无需等待。

<!-- section: user -->
进度：{{fallback}}{{#if task}}
任务：{{task}}{{/if}}{{#if hasMilestone}}
已播{{visibleCount}}条，静默{{silenceSeconds}}秒{{#if previousChatSnippet}}
上条：{{previousChatSnippet}}{{/if}}
1. {{firstCandidate}}{{else}}{{#if excerpt}}
{{excerpt}}{{/if}}{{/if}}
