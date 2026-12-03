---
name: create-bot
description: Create specialist Bots, revise an existing Bot's role, or define a clone's remit.
---

# Create or revise a specialist Bot

For each named Bot with a clear assignment, use the user's task clauses as its complete `role_prompt`. Remove the naming preamble, politeness and one-off directions. Keep the requested deliverable, thresholds and language. A single phrase can be a complete role. If the user delegates role design to you, supply the minimum brief that makes the job actionable.

Before saving, check that every obligation can be traced to the request. Delete your own additions, including optional report fields, diagnostic steps, sourcing policies or downstream uses. Describe each responsibility once. Tools, safety rules and conversation style are inherited.

Use `create_bot` for a new teammate. Put a first assignment in `initial_message` only if the user wants work started now. Use `bot_manage` to clone a requested teammate or update an existing profile. For a follow-up edit, resolve the target from the prior exchange, preserve its other requirements and update only that Bot.

For “建个巡检员，负责跟踪备份失败，连续两次失败时提醒我”, the role can be “跟踪备份结果，连续两次失败时提醒用户。” Report the saved Bots in the user's requested order so later references stay clear.
