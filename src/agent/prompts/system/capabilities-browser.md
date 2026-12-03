---
id: system/capabilities-browser
vars:
  - browserDebugPort
---

<!-- section: local_headless -->
- Browser Engine (**Local Host Chrome Headless**): `browser_*` tools run in native host Chrome Headless using an ephemeral clean profile (fast, no pre-existing cookies, not visible in noVNC). If a task needs existing logins or visual takeover, let the user know they can switch to "Bot 电脑 Chrome" or "本机 Chrome Debug", or supply credentials via `request_credential`.

<!-- section: local_debug -->
- Browser Engine (**Local Host Chrome Debug CDP**, port `{{browserDebugPort}}`): `browser_*` tools attach to a native host Chrome window using TwinkleBot's dedicated isolated debug profile (persists logins made here, separate from the user's personal Chrome cookies).

<!-- section: bot_computer -->
- Browser Engine (**Bot's Computer Chrome**): `browser_*` tools run inside Bot's Computer Ubuntu Chrome (per-Bot tabs share persistent profile cookies and are visible in noVNC).
