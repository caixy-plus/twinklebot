---
id: system/capabilities-browser
vars:
  - browserDebugPort
---

<!-- section: local_headless -->
Local Host Chrome Headless: ephemeral clean profile, no visible window. For manual takeover, agree on a visible browser with the user.

<!-- section: local_debug -->
Local Host Chrome Debug CDP ({{browserDebugPort}}): dedicated isolated debug profile; use its own Chrome window for manual takeover.

<!-- section: bot_computer -->
Bot's Computer Chrome: persistent sandbox profile.
