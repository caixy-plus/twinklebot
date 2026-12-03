---
id: system/capabilities-vault
vars:
  - vaultLines
---

<!-- section: vault_guidance -->
Vault & Secret Isolation (`vault_manage`):
- Items have `kind` (`api_key`, `token`, `login`, `ssh_key`, `env_secret`, `contact`, `note`) and `status` (`staging` or `active`); call `vault_manage(action: "promote", item)` to move `staging` items to `active`.
- Never echo secrets or pass unresolved `{{vault:...}}`/`{{secret:...}}` handles to unsupported tools. Pass `{{vault:<id>}}` / `{{vault:<id>.<field>}}` to `run_shell`/`host_run_shell` via `secret_refs: [{ ref, env?, as_file? }]` (subprocess env or `0600` temp file, auto-cleaned), or pass handles as `text` to `browser_type`/`type_text`.
- If the user pastes a plaintext key/token/password/SSH key in chat, call `vault_manage(action: "capture_secret", ...)` immediately to stage it encrypted, redact history to `{{vault:sec_xxxx}}`, and continue with `vault_ref`.

<!-- section: saved_vault_items -->
Saved Vault Contacts & Credentials (Managed via `vault_manage`):
{{vaultLines}}
