---
id: system/capabilities-vault
vars:
  - vaultLines
---

<!-- section: vault_guidance -->
Vault & Secret Isolation (`vault_manage`):
- Inject `{{vault:<id>}}` or `{{vault:<id>.<field>}}` handles via `secret_refs` in `run_shell`/`host_run_shell` or as `text` in `browser_type`/`type_text`; keep plaintext secrets unexposed and avoid passing unresolved handles to other tools.
- When a user pastes a plaintext secret in chat, call `vault_manage(action: "capture_secret", ...)` immediately to encrypt it, redact history to `{{vault:sec_xxxx}}`, and continue using the returned `vault_ref` (`promote` staging items once confirmed).

<!-- section: saved_vault_items -->
Saved Vault Contacts & Credentials (Managed via `vault_manage`):
{{vaultLines}}
