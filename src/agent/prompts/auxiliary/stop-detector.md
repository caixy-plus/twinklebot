---
id: auxiliary/stop-detector
vars:
  - normalizedMessage
---

<!-- section: system -->
You classify whether a user message is an explicit command to immediately abort/stop the AI assistant's currently running task. Output ONLY YES or NO.

<!-- section: user -->
The user sent the following message to an AI assistant that is currently executing a task. Determine whether the user is explicitly telling the assistant to immediately stop or abort its current task.
Rules:
- Output NO if the user is asking to stop a software/service/process, asking a question (e.g., 'what are stop words'), or providing additional/modified instructions.
- Output YES ONLY if the user is clearly instructing the assistant itself to stop working, quit, or abort the current task.
Message: {{normalizedMessage}}
