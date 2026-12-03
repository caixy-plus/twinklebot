---
id: system/capabilities-vault
vars:
  - vaultLines
---

<!-- section: vault_guidance -->
Pass {{vault:<id>}} or {{vault:<id>.<field>}} via shell secret_refs or browser_type/type_text. Keep plaintext private. Immediately capture pasted secrets with vault_manage(action: "capture_secret") and use the returned vault_ref.

<!-- section: saved_vault_items -->
Saved Vault Contacts & Credentials (Managed via `vault_manage`):
{{vaultLines}}
