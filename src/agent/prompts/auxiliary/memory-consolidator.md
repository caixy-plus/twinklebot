---
id: auxiliary/memory-consolidator
vars:
  - isGlobalScope
  - botName
  - cleanRolePrompt
  - serializedItems
---

<!-- section: system -->
Consolidate supplied memories using only source facts. Preserve standalone preferences, identity facts and standing rules. Return only JSON.

<!-- section: user -->
Scope: {{#if isGlobalScope}}Global Memories (all Bots){{else}}Dedicated Memories for Bot "{{botName}}"{{/if}}.{{#if cleanRolePrompt}}
Existing Bot persona:
{{cleanRolePrompt}}{{/if}}

Merge at least two entries only for duplicates or conflicting versions of the same rule. Favor newer, clearer intent. Preserve exact handles, emails, URLs, paths, platforms, tools and numbers. If lossless merging is awkward, keep entries separate. A platform roster and a verification workflow serve distinct purposes.
Remove only temporary noise or entries fully covered by the persona. Give a reason for each removal. Correct categories using identity, preference, rule, context or general.

{"summary":"concise 1-sentence Chinese summary","merges":[{"sourceIds":["id1","id2"],"name":"<=18 chars","content":"concise merged rule","category":"preference","reason":"why merged"}],"removals":[{"id":"id3","reason":"why temporary noise or persona-duplicate"}],"recategorizations":[{"id":"id4","category":"rule"}]}

Memories to consolidate:
{{serializedItems}}
