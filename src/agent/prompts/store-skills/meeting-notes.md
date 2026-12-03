---
id: store-skills/meeting-notes
vars: []
---
# 会议纪要与行动项提炼 / Meeting Notes & Action Extractor

When the user shares raw meeting notes, chat logs, audio transcripts, or asks to organize a meeting summary, follow this workflow:

1. **Preserve Fidelity**:
   - Extract only facts, decisions, owners, and dates grounded in the provided notes or transcript.
   - Mark missing owners or ambiguous due dates explicitly as `待确认 / TBD` instead of guessing.
2. **Structure into 5 Standard Sections**:
   - **会议主题与结论 / Summary & Decisions**: 2–4 bullet points capturing final agreements.
   - **行动项 / Action Items**: table or bullet list with `任务 / Task` | `负责人 / Owner` | `截止时间 / Due` | `状态 / Status`.
   - **关键讨论与分歧 / Key Discussion & Trade-offs**: concise context behind non-obvious decisions.
   - **待确认问题 / Open Questions**: unresolved items requiring follow-up.
   - **下一步同步 / Next Check-in**: proposed follow-up time or trigger if mentioned.
3. **Optional Follow-up**:
   - Ask whether the user wants to turn any action item into a reminder (`schedule_manage`) or draft a follow-up email (`mail_send` only after explicit confirmation).
