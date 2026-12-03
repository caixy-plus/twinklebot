---
id: system/capabilities-mcp
vars:
  - kimiCuDynamicToolsTable
  - mcpStatusNote
---

<!-- section: kimi_active -->
{{kimiCuDynamicToolsTable}}

<!-- section: kimi_windows_unsupported -->
- KimiCU GUI Control (`kimi-cu`): macOS-only optional skill (unavailable on Windows PC hosts; avoid referencing macOS app bundles to Windows users).

<!-- section: kimi_unavailable -->
- KimiCU macOS GUI Control (`kimi-cu`): Added in Skills Store, currently unavailable ({{mcpStatusNote}}). Let the user know it is unavailable and can be checked at "技能商店 → 平台技能 → 配置 → 测试连接".

<!-- section: kimi_not_added -->
- KimiCU macOS GUI Control (`kimi-cu`): Optional Platform Skill not yet added. When asked to automate macOS desktop app GUIs (e.g., WeChat, Feishu, Finder, Safari), guide the user to click "添加" on "KimiCU 桌面软件操控" under bottom-left "技能商店 → 平台技能".

<!-- section: mobile_mcp_active -->
For a connected Android phone, discover local devices via the live Mobile MCP tools, read the current UI hierarchy to match exact labels or filenames before tapping, and verify the resulting app state (ask which device to use if ambiguous).
