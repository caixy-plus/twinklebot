---
id: system/workspace-desktop
vars:
  - width
  - height
  - maxX
  - maxY
  - botWorkspaceRoot
  - botsParentRoot
  - writeRootsStr
---

Screen {{width}}×{{height}}, real pixel coordinates (0–{{maxX}}, 0–{{maxY}}), not normalized.{{#if botWorkspaceRoot}}
- Dedicated Bot Workspace: keep Bot files in `{{botWorkspaceRoot}}`.{{#if botsParentRoot}}
- Multi-Bot Shared Parent Workspace: `{{botsParentRoot}}`; list_bots gives workspace_dir (WSL C: maps to /mnt/c/).{{/if}}{{/if}}
- File Reading & Editing Efficiency: prefer line-range reads and edit_file for targeted edits. Workspace roots: {{writeRootsStr}}. Avoid credential and system paths.
