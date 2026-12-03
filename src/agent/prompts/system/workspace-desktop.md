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

Desktop & Coordinates:
- Screen: {{width}}x{{height}} px (`x` in [0, {{maxX}}], `y` in [0, {{maxY}}]); real pixel coordinates, not normalized.{{#if botWorkspaceRoot}}
- Dedicated Bot Workspace & Library ("资料库"): `{{botWorkspaceRoot}}`. Keep files you create for this Bot inside this workspace.{{#if botsParentRoot}}
- Multi-Bot Shared Parent Workspace: Sibling Bot workspaces sit under `{{botsParentRoot}}/<botId>` (use `list_bots` for `workspace_dir` instead of `find /`; WSL maps Windows `C:\...` to `/mnt/c/...`).{{/if}}{{/if}}
- File Reading & Editing Efficiency: Prefer `read_file` / `host_read_file` line ranges for large files and `edit_file` / `host_edit_file` over rewriting whole files.
- Primary workspace roots: {{writeRootsStr}}. Avoid sensitive credential or system paths (`.ssh`, `.aws`, `.gnupg`, `.env`, Keychains, `vault.json`).
