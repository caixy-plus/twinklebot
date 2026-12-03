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
Distill the current task progress. 输出 JSON {"summary":"正在＋动作和对象","chat":0}。摘要8–12字，省称呼、标点、命令、路径和工具名。仅带编号的是主模型指定的关键进展；适合现在展示填1，否则填0。重复、15秒内或无编号只写摘要。

<!-- section: user -->
进度：{{fallback}}{{#if task}}
任务：{{task}}{{/if}}{{#if hasMilestone}}
已播{{visibleCount}}条，静默{{silenceSeconds}}秒{{#if previousChatSnippet}}
上条：{{previousChatSnippet}}{{/if}}
1. {{firstCandidate}}{{else}}{{#if excerpt}}
{{excerpt}}{{/if}}{{/if}}
