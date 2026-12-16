# Changelog

## 0.1.0 — 2026-12-16

First standalone open-source release of the MailGlass MCP tool layer.

- 14 tools mirroring the hosted MailGlass MCP (`create_inboxes`, `list_inboxes`,
  `list_messages`, `get_message`, `wait_for_code`, `await_verification`,
  `extract_fields`, `delete_message`, `delete_inbox`, `send_email`,
  `manage_extract_rules`, `manage_webhooks`, `translate_email`, `get_usage`),
  implemented over the public REST API.
- Stdio transport via `@modelcontextprotocol/sdk`; token from
  `MAILGLASS_API_TOKEN`, optional `MAILGLASS_BASE_URL` / `MAILGLASS_PROJECT_ID`.
- `extract_fields` runs locally with the same validation as the hosted tool
  (1–8 fields, 256-char patterns, nested-quantifier rejection).
- `get_usage` returns the REST-visible subset (project + inbox count) and
  documents that plan limits/counters require the hosted tool or console.
- Unit and MCP-dispatch tests with a mocked API; live end-to-end verification
  against the production API (onboard → create → receive → wait/extract →
  reclaim) at release time.
