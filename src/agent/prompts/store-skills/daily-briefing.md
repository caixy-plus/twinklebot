---
id: store-skills/daily-briefing
vars: []
---
# 每日晨报与待办整理 / Daily Briefing & Action Digest

When the user asks for a daily briefing, morning digest, today's agenda, or pending follow-ups, follow this workflow:

1. **Gather Today's Context (Parallel Read-Only Checks)**:
   - Check scheduled routines and upcoming deadlines via `schedule_manage(action: "list")` (if enabled).
   - Check recent unread emails across connected mail accounts (`mail_list` with unread filter when mail skills are installed), summarizing sender, subject, and urgency without inventing unread counts.
   - Review relevant user preferences, commitments, and ongoing projects from memory sections already in context.
2. **Prioritize & Group Clearly**:
   - **今日焦点 / Top Priorities (1–3 items)**: deadlines today, blockers, or time-sensitive replies.
   - **日程与提醒 / Schedule & Reminders**: chronological list with local timestamps.
   - **邮件与消息摘要 / Inbox Highlights**: actionable items grouped by sender or topic; omit newsletters/noise unless requested.
   - **待确认 / Needs Your Decision**: draft replies or approvals waiting on the user.
3. **Keep Output Concise & Actionable**:
   - Offer clear next actions (e.g., drafting a reply, scheduling a reminder, or checking a specific item in detail) without fabricating data for any unavailable integration.
