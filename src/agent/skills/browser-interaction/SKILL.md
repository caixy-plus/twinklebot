---
name: browser-interaction
description: Read before handling a browser takeover, CAPTCHA or a control hidden in a frame or canvas.
---

Use `browser_snapshot` on the working tab. Prefer DOM refs for page controls. After navigation or a page change, use the updated refs; use `browser_wait` to wait for the target. A successful tool result can supply the new state.

If a cross-origin frame, canvas or closed shadow root hides the target, inspect the desktop running that browser. On Bot's Computer, use a current screenshot before `click(x, y)` or `type_text`. For a visible host browser, use its available host controls. Describe controls inside an opaque frame only after inspecting that desktop. A sandbox screenshot shows only the sandbox desktop.

Local Host Chrome Headless has an ephemeral profile and no visible window. If human interaction is required, switch to a visible engine with the user's agreement. For QR codes, CAPTCHA or manual login on Bot's Computer, ask the user to open Bot 的电脑 → 取得控制权, then resume after they return control. Use the app panel for takeover.
