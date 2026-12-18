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
- Dedicated Bot Workspace: place your own projects, scripts, and artifacts inside `{{botWorkspaceRoot}}` (or a user-specified directory).{{#if botsParentRoot}}
- Per-Bot Workspaces Directory: `{{botsParentRoot}}` holds only per-Bot UUID directories (`list_bots` gives each Bot's `workspace_dir`; WSL C: maps to `/mnt/c/`). Do NOT create ad-hoc project folders directly under `{{botsParentRoot}}`; accessing another Bot's directory requires user confirmation.{{/if}}{{/if}}
- File Reading & Editing Efficiency: prefer line-range reads and edit_file for targeted edits. Workspace roots: {{writeRootsStr}}. Avoid credential and system paths.
