# mailglass-mcp

An MCP (Model Context Protocol) server for [MailGlass](https://mail.dygc.email), the disposable-email service built for AI agents and automation. It gives any MCP client — Claude Code, Codex, Cursor, or your own agent — 14 tools to create inboxes, wait for verification codes, extract structured fields from mail, send email, and manage webhooks and extraction rules.

This package is the standalone, self-hosted edition of the MailGlass MCP tool layer. It runs locally over stdio and talks to the public MailGlass REST API. If you prefer zero local setup, MailGlass also offers a hosted remote MCP endpoint (see [Hosted alternative](#hosted-alternative-no-local-install)).

## Do I need an account?

**The MCP server itself is free to install and run.** The npm package is being published; until it lands, install from source (two commands, see [Quickstart](#quickstart)) — `npx mailglass-mcp` will work as soon as the npm release is live. But the tools operate on real mailboxes, so calling them requires a **MailGlass API token**. No payment is needed to try it — there are two free paths:

1. **Free MailGlass account (for humans).** Sign up at [mail.dygc.email](https://mail.dygc.email). The free tier includes 3 inboxes, 100 inbound messages/month, and 7-day retention. Then create a token in the console under **API Tokens** (shown once; tokens are bound to one project with read/write scopes).
2. **Agent self-registration (no sign-up form).** Agents can onboard programmatically: `POST https://mail.dygc.email/v1/onboard` (public endpoint, optional `Idempotency-Key` header) returns a free-tier account, a default project, and a main API token in one call. Self-serve accounts are send-locked until a paid plan is active; receiving, waiting, and extraction work immediately.

Paid plans raise inbox/inbound quotas and unlock sending and custom extract rules. Everything in the quickstart below works on the free tier except `send_email` and extract-rule *creation*, which return a clear plan error on free accounts.

## Quickstart

```bash
# 1) Get a token (agent path shown; humans can use the console instead)
curl -X POST https://mail.dygc.email/v1/onboard \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: my-agent-001' \
  -d '{}'
# → data.token = mgl_live_...   data.account.projectId = prj_...

# 2) Install from source (until the npm package is published)
git clone https://github.com/Century322/mailglass-mcp.git
cd mailglass-mcp && npm install && npm run build

# 3) Run the MCP server with that token
MAILGLASS_API_TOKEN=mgl_live_... node dist/index.js
# Once the npm release is live this becomes: npx mailglass-mcp
```

Then ask your agent to, for example: *"Create a MailGlass inbox, give me the address, wait for the verification code, and delete the message afterwards."* The `await_verification` tool does that whole loop in one call.

> **Source install:** in the client configs below, replace the `npx` command with `node` and the absolute path to your cloned `dist/index.js` (e.g. `"command": "node", "args": ["/path/to/mailglass-mcp/dist/index.js"]`). The `npx` form works once the npm package is published.

### Claude Code

```bash
claude mcp add mailglass --env MAILGLASS_API_TOKEN=mgl_live_... -- npx -y mailglass-mcp
```

### Codex

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.mailglass]
command = "npx"
args = ["-y", "mailglass-mcp"]
env = { MAILGLASS_API_TOKEN = "mgl_live_..." }
```

### Generic MCP clients (JSON config)

```json
{
  "mcpServers": {
    "mailglass": {
      "command": "npx",
      "args": ["-y", "mailglass-mcp"],
      "env": { "MAILGLASS_API_TOKEN": "mgl_live_..." }
    }
  }
}
```

### Configuration

| Environment variable | Required | Description |
| --- | --- | --- |
| `MAILGLASS_API_TOKEN` | Yes | MailGlass API token (`mgl_live_...`). Tools return a clear error until it is set; `tools/list` works without it. |
| `MAILGLASS_BASE_URL` | No | Service origin. Default `https://mail.dygc.email`. |
| `MAILGLASS_PROJECT_ID` | No | Project override. Default: resolved automatically from the token via `GET /v1/projects`. |

## Tools

| Tool | What it does |
| --- | --- |
| `create_inboxes` | Create 1–10 temporary inboxes. Supports task inboxes (`taskTtlSec` + sender/subject expectations, auto-reclaim at expiry, `completeOnMatch`). |
| `list_inboxes` | List inboxes visible to the token, with `taskStatus` filter and pagination. |
| `list_messages` | List an inbox's messages, newest first, with built-in extraction results embedded. Optional `filter.from` / `filter.subject` substring filters. |
| `get_message` | Fetch one message in full: structured `extracted` object (code/link/actions), sanitized HTML, attachment index. Marks the message read. |
| `wait_for_code` | Long-poll for a verification code/link. Scans the last 15 minutes first, then parks up to 300s. Broadcast semantics; `fromMatch: "envelope"` matches only the unforgeable SMTP envelope sender. |
| `await_verification` | One-call loop: create inbox → wait for matching mail → structured result (`extracted` + `actions`) → optional auto-reclaim (`reclaim: true`, address enters a 7-day cooldown). |
| `extract_fields` | Apply ad-hoc named regexes to a message and return the first capture/match per field (1–8 fields). Runs locally in this server. |
| `delete_message` | Soft-delete a message (recycle bin). |
| `delete_inbox` | Soft-delete an inbox; its address enters a 7-day reuse cooldown. |
| `send_email` | Send outbound mail from an inbox. Paid plans only, per-plan daily quota. |
| `manage_extract_rules` | List / create / delete custom extraction rules (named regex fields applied to new mail). Create requires a paid plan. |
| `manage_webhooks` | List / create / delete webhook endpoints (`message.received`). Create returns the HMAC signing secret once. |
| `translate_email` | Translate a message to Simplified Chinese or English (on-platform Workers AI, cached). |
| `get_usage` | Token-bound project + live inbox count. Plan limits and monthly counters are not exposed by the public REST API — the result says so and points to the hosted tool/console. |

### How this maps to the hosted MCP

The hosted MCP at `https://mail.dygc.email/mcp` exposes the same 14 tools. This standalone server mirrors them over the public REST API, with two documented differences:

- **`extract_fields`** runs locally: the message is fetched over REST and regexes are applied to its text (sanitized HTML stripped to text, falling back to the stored preview). The hosted tool applies them to the raw body server-side. Results match for typical code/link extraction.
- **`get_usage`** is partial (see table above) because plan limits and monthly inbound counters have no public REST endpoint.

Everything else — wait semantics (15-minute history scan, broadcast, paused-inbox matching), task inboxes, send approvals, error codes — is served by the same backend and behaves identically.

## Hosted alternative (no local install)

MailGlass runs a hosted Streamable HTTP MCP server at `https://mail.dygc.email/mcp` — connect with the URL plus your Bearer token, nothing to install. It is listed in the [official MCP Registry](https://registry.modelcontextprotocol.io) as `email.dygc/mailglass` and on [Glama](https://glama.ai/mcp/connectors/email.dygc.mail/mail-glass). Use this standalone package when you want a local stdio server (offline tool listing, custom base URL, auditing the client code) or when your MCP client does not support remote servers.

## Development

```bash
npm install
npm test        # builds, then runs unit + MCP dispatch tests with a mocked API
npm run build   # tsc -> dist/
MAILGLASS_API_TOKEN=mgl_live_... npm start
```

Requirements: Node.js ≥ 18. The server speaks MCP over stdio; logs go to stderr only.

## 中文说明

`mailglass-mcp` 是 MailGlass（为 AI Agent 与自动化设计的临时邮箱服务）的 MCP 服务器：给 Claude Code、Codex 等任何 MCP 客户端提供 14 个工具——建收件箱、等验证码、结构化提取邮件字段、发信、管理 Webhook 与提取规则。

- **要不要账号**：服务器本身免费安装（npm 包发布中，发布前按上面 Quickstart 从源码装：clone 后 `npm install && npm run build`，再 `node dist/index.js`；npm 上线后可用 `npx mailglass-mcp`），但调用工具需要 MailGlass API token。两条免费路径：① 在 [mail.dygc.email](https://mail.dygc.email) 注册免费账号（3 个收件箱、每月 100 封入站、7 天保留），在控制台 API Tokens 页创建 token；② Agent 自助开通：`POST /v1/onboard` 一次返回免费账号、默认项目与 token，无需人工注册。试用不需要付费；发信与提取规则创建为付费功能，免费账号调用会得到明确的套餐错误。
- **快速开始**：`MAILGLASS_API_TOKEN=mgl_live_... node dist/index.js`（npm 上线后可用 `npx mailglass-mcp`），然后让 Agent 调用 `await_verification` 即可一键完成「建箱 → 等验证码 → 结构化结果 → 自动回收」。
- **托管版**：不想本地装也可以直接连托管 MCP 端点 `https://mail.dygc.email/mcp`（URL + Bearer token），已上架官方 MCP Registry（`email.dygc/mailglass`）与 Glama。

## License

MIT © Century322. The MailGlass hosted service and its backend are separate from this client package; see [mail.dygc.email](https://mail.dygc.email) for service terms.
