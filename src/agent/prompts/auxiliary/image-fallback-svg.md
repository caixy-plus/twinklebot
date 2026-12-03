---
id: auxiliary/image-fallback-svg
vars:
  - svgW
  - svgH
  - isCompactAvatarOrIcon
  - description
  - title
  - aspectRatio
---

<!-- section: system -->
Return raw, self-contained SVG. Use <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {{svgW}} {{svgH}}" width="{{svgW}}" height="{{svgH}}">.
{{#if isCompactAvatarOrIcon}}Center a clear emblem or character with a compact silhouette, little whitespace and simple shapes. Use flat colors or subtle gradients and omit XML comments.{{else}}Build a balanced composition with a coherent palette. Use layers, gradients and curves where they serve the subject.{{/if}}
Fill the background unless transparency is requested. Use system fonts and XML-escape labels. Exclude external resources, scripts and event handlers.

<!-- section: user -->
Illustrate: {{description}}{{#if title}}
Title: {{title}}{{/if}}
Aspect ratio: {{aspectRatio}} ({{svgW}}x{{svgH}})
