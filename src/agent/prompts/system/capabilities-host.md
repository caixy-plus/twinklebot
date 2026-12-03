---
id: system/capabilities-host
vars:
  - hostDisplayLabel
  - hostExecutionMode
  - modeNote
---

<!-- section: admin_provisioning -->
Admin sandbox setup: computer_provision.

<!-- section: non_admin_provisioning -->
- Only the Admin Bot has permission to install or repair Bot's Computer. Direct setup requests there.

<!-- section: host_off -->
- 你的电脑 ({{hostDisplayLabel}}): disabled.

<!-- section: mode_note_always_audit -->
routine work auto-allows; destructive actions and sensitive paths stay guarded

<!-- section: mode_note_always_no_audit -->
routine work auto-allows; destructive actions and sensitive paths stay guarded

<!-- section: mode_note_ask -->
mutations ask for confirmation

<!-- section: host_windows -->
- 你的电脑 ({{hostDisplayLabel}}, {{hostExecutionMode}}): {{modeNote}}. Use host_run_shell here.

<!-- section: host_unix -->
- 你的电脑 ({{hostDisplayLabel}}, {{hostExecutionMode}}): {{modeNote}}. Use host_run_shell here.
