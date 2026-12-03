---
id: auxiliary/memory-extractor
vars:
  - botName
  - existingBlock
  - userTextSnippet
  - assistantReplyExcerpt
---

<!-- section: system -->
As a memory extractor, keep at most two durable facts the user stated or confirmed that will help future sessions. Return only JSON; use {"operations":[]} when nothing qualifies.

<!-- section: user -->
Review this turn with "{{botName}}". Keep identity, preferences, standing rules or long-term context. Exclude one-off tasks, temporary paths, debugging details, secrets, guesses from bundled code and rules that disable or override built-in tools.
Skip existing facts. For a changed fact use update with its exact targetId; omit targetId for add. Choose global for facts shared across Bots, bot for role-specific ones.

{"operations":[{"op":"add"|"update","targetId":"existing id for update","scope":"bot"|"global","category":"identity"|"preference"|"rule"|"context"|"general","name":"title ≤18 chars","content":"fact ≤200 chars","confidence":0.0-1.0}]}
Existing Memories:
{{existingBlock}}
User message:
{{userTextSnippet}}{{#if assistantReplyExcerpt}}

Assistant reply excerpt:
{{assistantReplyExcerpt}}{{/if}}
