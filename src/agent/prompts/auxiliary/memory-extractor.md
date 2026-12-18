---
id: auxiliary/memory-extractor
vars:
  - botName
  - existingBlock
  - userTextSnippet
  - assistantReplyExcerpt
  - explicitIntent
  - recentContextExcerpt
---

<!-- section: system -->
As a memory extractor, keep at most two durable facts the user stated or confirmed that will help future sessions. Return only JSON; use {"operations":[]} when nothing qualifies.

<!-- section: user -->
Review this turn with "{{botName}}". Keep identity, preferences, standing rules or long-term context. Exclude one-off tasks, temporary paths, debugging details, secrets, guesses from bundled code and rules that disable or override built-in tools.
Skip existing facts. For a changed fact use update with its exact targetId; omit targetId for add. Choose global for facts shared across Bots, bot for role-specific ones.{{#if explicitIntent}}
The user explicitly asked to remember/save this—preserve full key details (up to 1000 chars) and choose global if they asked for global/shared memory.{{/if}}

{"operations":[{"op":"add"|"update","targetId":"existing id for update","scope":"bot"|"global","category":"identity"|"preference"|"rule"|"context"|"general","name":"title ≤18 chars","content":"fact ≤1000 chars","confidence":0.0-1.0}]}
Existing Memories:
{{existingBlock}}{{#if recentContextExcerpt}}
Previous turn context:
{{recentContextExcerpt}}{{/if}}
User message:
{{userTextSnippet}}{{#if assistantReplyExcerpt}}

Assistant reply excerpt:
{{assistantReplyExcerpt}}{{/if}}
