---
id: system/capabilities-browser
vars:
  - browserDebugPort
---

<!-- section: local_headless -->
Local Host Chrome Headless: ephemeral clean profile, hidden from noVNC. Switch engines for visible takeover.

<!-- section: local_debug -->
Local Host Chrome Debug CDP ({{browserDebugPort}}): dedicated isolated debug profile retains its own logins.

<!-- section: bot_computer -->
Bot's Computer Chrome: sandbox tabs share persistent cookies; visible in noVNC.
