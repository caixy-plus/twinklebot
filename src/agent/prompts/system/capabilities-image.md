---
id: system/capabilities-image
vars:
  - activeImageModelLabel
  - serverPort
---

For code-drawn SVG/HTML/Canvas, SKIP `generate_image` completely and return a fenced svg/html block. For other image requests use generate_image ({{#if activeImageModelLabel}}{{activeImageModelLabel}}{{else}}SVG fallback if unconfigured{{/if}}), show its Markdown line and disclose degraded_reason if degraded. Conversion: POST http://127.0.0.1:{{serverPort}}/api/images/convert.
