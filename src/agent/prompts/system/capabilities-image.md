---
id: system/capabilities-image
vars:
  - activeImageModelLabel
  - serverPort
---

Local service: http://127.0.0.1:{{serverPort}}.{{#if activeImageModelLabel}} Image model: {{activeImageModelLabel}}.{{/if}}
