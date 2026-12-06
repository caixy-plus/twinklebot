---
id: auxiliary/thinking-summarizer
vars:
  - fallback
  - task
  - hasMilestone
  - visibleCount
  - silenceSeconds
  - firstCandidate
  - previousChatSnippet
  - excerpt
---

<!-- section: system -->
Distill the current task progress. 仅返回 JSON。"summary" 用 8–12 字写当前动作，省略命令和路径。比较候选和已说内容："chat" 在新事实回答了部分问题、排除了可能或改变后续安排时填 1。操作、索引和重复印证填 0。

<!-- section: user -->
进度：{{fallback}}{{#if task}}
任务：{{task}}{{/if}}{{#if previousChatSnippet}}
已说：{{previousChatSnippet}}{{/if}}{{#if hasMilestone}}
1. {{excerpt}}{{/if}}
