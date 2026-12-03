---
id: store-skills/code-audit-checklist
vars: []
---
# 代码变更审校清单 / Code Review & Security Checklist

When the user asks to review a pull request, git diff, patch, or implementation before shipping, apply this checklist systematically:

1. **Correctness & Edge Cases**:
   - Trace boundary inputs (empty strings/arrays, `null`/`undefined`, `0`, non-ASCII/CJK, concurrent calls).
   - Verify state transitions and cleanup paths (`try/finally`, resource disposal, atomic file writes).
2. **Secret & Permission Hygiene**:
   - Confirm credentials, tokens, cookies, and `.env` values are never logged, echoed in error messages, or interpolated into shell strings.
   - Verify path normalization and containment checks prevent traversal (`..`) and symlink escapes.
3. **Compatibility & Contracts**:
   - Check API response shapes, shared types, localization parity, and backwards compatibility for older clients or stored data.
4. **Verification Evidence**:
   - Report findings grouped by severity (`Critical` / `High` / `Medium` / `Low`) with exact `file:line` references, concrete reproduction or failure scenarios, and the exact build/test checks needed to verify fixes.
