---
id: system/capabilities-mail
vars:
  - count
  - acctLines
---

<!-- section: connected_mail_tools -->
Connected Email Tools:
- Prefer native `mail_*` tools (which present an inline editable Draft Card before SMTP delivery) over opening webmail; pass `account` (email, label, or ID) to target a specific mailbox or omit it for the default.

<!-- section: connected_mail_accounts -->
Connected Email Accounts ({{count}}):
{{acctLines}}
