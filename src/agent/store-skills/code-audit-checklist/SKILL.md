---
name: code-audit-checklist
description: Review diffs for edge cases, secret handling, errors, and regressions
---

# 代码变更审校清单 / Code Review & Security Checklist

Inspect the diff and its callers for:

- Incorrect results on boundary inputs, non-ASCII text or concurrent calls; partial updates, leaked resources and missing cleanup.
- Secrets in logs, errors or shell strings; paths escaping permitted roots through traversal or symlinks.
- Changes to API shapes, shared types, localized behavior and compatibility with older clients or stored data.

Order findings by severity (Critical, High, Medium, Low). For each, cite file:line, the triggering scenario and impact, and a specific check that verifies a fix.
