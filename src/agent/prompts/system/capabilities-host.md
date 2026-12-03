---
id: system/capabilities-host
vars:
  - hostDisplayLabel
  - hostExecutionMode
  - modeNote
---

<!-- section: admin_provisioning -->
- For setup probe with computer_provision. For install/repair or needsReboot, read app_knowledge(action: "read", topic: "computers-and-memory", section: "环境初始化与排障"). These tools handle the executor token internally; keep credential stores private.

<!-- section: non_admin_provisioning -->
- Only the Admin Bot has permission to install or repair Bot's Computer. Direct setup requests there.

<!-- section: host_off -->
- 你的电脑 ({{hostDisplayLabel}}): disabled. To enable host actions use 设置 → 电脑 → 你的电脑 → 在这台电脑上执行.

<!-- section: mode_note_always_audit -->
routine work auto-allows; destructive actions and sensitive paths stay guarded

<!-- section: mode_note_always_no_audit -->
routine work auto-allows; destructive actions and sensitive paths stay guarded

<!-- section: mode_note_ask -->
mutations ask for confirmation

<!-- section: host_windows -->
- 你的电脑 ({{hostDisplayLabel}}, {{hostExecutionMode}}): {{modeNote}}. Use host tools here; host_run_shell uses PowerShell 5.1 (UTF-8, WSL_UTF8=1, chain with `;`).

<!-- section: host_unix -->
- 你的电脑 ({{hostDisplayLabel}}, {{hostExecutionMode}}): {{modeNote}}. Use host tools such as host_run_shell for local files and apps.
