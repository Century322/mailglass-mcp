import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { MailGlassClient, MailGlassError } from './client.js'
import { applyFields, stripHtmlToText, validateFields } from './extract.js'

/**
 * The 14 MailGlass tools, mirroring the hosted MCP at https://mail.dygc.email/mcp
 * as closely as the public REST API allows. Two documented differences:
 * - extract_fields runs locally: the message is fetched over REST and the
 *   regexes are applied to its text (sanitized HTML stripped to text, or the
 *   stored preview). The hosted tool applies them to the raw body server-side.
 * - get_usage is partial: plan limits and monthly inbound counters are not
 *   exposed by the public REST API, so this returns what REST can prove
 *   (project + inbox count) and says so.
 */

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

function ok(data: unknown): ToolResult {
  const structured =
    data !== null && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : { result: data }
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: structured,
  }
}

function fail(err: unknown): ToolResult {
  const message =
    err instanceof MailGlassError || err instanceof Error ? err.message : String(err)
  return { content: [{ type: 'text', text: message }], isError: true }
}

function guard<A>(fn: (args: A) => Promise<unknown>): (args: A) => Promise<ToolResult> {
  return async (args: A) => {
    try {
      return ok(await fn(args))
    } catch (err) {
      return fail(err)
    }
  }
}

const messageFilter = z
  .object({
    from: z.string().trim().max(254).optional(),
    subject: z.string().trim().max(256).optional(),
  })
  .strict()

const fieldsRecord = z.record(z.string(), z.string())

const expectation = z.object({
  expectFrom: z.string().trim().min(1).max(254).optional(),
  expectSubject: z.string().trim().min(1).max(256).optional(),
})

const WEBHOOK_EVENTS = ['message.received'] as const

export function registerTools(server: McpServer, client: MailGlassClient): void {
  server.registerTool(
    'create_inboxes',
    {
      description:
        'Create one or more temporary inboxes (subject to the plan inbox quota; 10 per call). ' +
        'Returns the created inbox objects; per-item failures (e.g. taken addresses) are listed in `errors`. ' +
        'The token-bound project is used; an optional `projectId` is accepted but must match it. ' +
        'Task inboxes: pass taskTtlSec (+ expectFrom and/or expectSubject, optional completeOnMatch) with count=1 ' +
        'to declare an ephemeral task — the inbox auto-reclaims at expiry and, with completeOnMatch, the first ' +
        'matching mail flips it to completed; query via list_inboxes taskStatus filter.',
      inputSchema: {
        count: z.number().int().min(1).max(10).default(1).describe('How many inboxes to create (default 1). localPart only applies when count is 1.'),
        projectId: z.string().trim().max(64).optional().describe('Optional: must equal the token-bound project. Omit to use the token-bound project.'),
        localPart: z.string().trim().toLowerCase().max(32).optional().describe('Exact local part for a single inbox; omit to auto-generate a random one.'),
        domain: z.string().trim().toLowerCase().max(253).optional().describe('Receiving domain; defaults to the first configured domain.'),
        displayLabel: z.string().trim().max(64).optional().describe('Optional display label for the inbox(es).'),
        taskTtlSec: z.number().int().min(60).max(2592000).optional().describe('Declare a task inbox with this TTL (60s..30d). Requires count=1.'),
        expectFrom: z.string().trim().min(1).max(254).optional().describe('Case-insensitive substring matched against the sender.'),
        expectSubject: z.string().trim().min(1).max(256).optional().describe('Case-insensitive substring matched against the subject.'),
        completeOnMatch: z.boolean().optional().describe('Mark the task completed on the first matching mail (default false).'),
        expectations: z.array(expectation).min(1).max(10).optional().describe('Multiple expectations; the task completes only when all match. Mutually exclusive with expectFrom/expectSubject.'),
      },
    },
    guard(async (args) => {
      const projectId = await client.checkedProjectId(args.projectId)
      const hasTask =
        args.taskTtlSec !== undefined ||
        args.expectFrom !== undefined ||
        args.expectSubject !== undefined ||
        args.completeOnMatch !== undefined ||
        args.expectations !== undefined
      if (hasTask && args.count > 1) {
        throw new MailGlassError('forbidden', 'Task parameters require count = 1', 403)
      }
      if (args.count === 1) {
        const body: Record<string, unknown> = { projectId }
        if (args.localPart !== undefined) body.localPart = args.localPart
        if (args.domain !== undefined) body.domain = args.domain
        if (args.displayLabel !== undefined) body.displayLabel = args.displayLabel
        if (args.taskTtlSec !== undefined) {
          const task: Record<string, unknown> = { taskTtlSec: args.taskTtlSec }
          if (args.expectFrom !== undefined) task.expectFrom = args.expectFrom
          if (args.expectSubject !== undefined) task.expectSubject = args.expectSubject
          if (args.completeOnMatch !== undefined) task.completeOnMatch = args.completeOnMatch
          if (args.expectations !== undefined) task.expectations = args.expectations
          body.task = task
        } else if (hasTask) {
          throw new MailGlassError('validation_failed', 'taskTtlSec is required when task parameters are used', 400)
        }
        const { data } = await client.request('POST', '/inboxes', { body })
        return { inboxes: [data.inbox], errors: [] }
      }
      const body: Record<string, unknown> = { projectId, count: args.count }
      if (args.domain !== undefined) body.domain = args.domain
      if (args.displayLabel !== undefined) body.displayLabel = args.displayLabel
      const { data } = await client.request('POST', '/inboxes/batch', { body })
      const results: Array<{ ok: boolean; inbox?: unknown; error?: string }> = data?.results ?? []
      return {
        inboxes: results.flatMap((r) => (r.ok && r.inbox ? [r.inbox] : [])),
        errors: results.flatMap((r) => (!r.ok && r.error ? [r.error] : [])),
      }
    }),
  )

  server.registerTool(
    'list_inboxes',
    {
      description:
        'List the inboxes visible to the API token (scoped to the token project). Paginated: limit/offset, response echoes both.',
      inputSchema: {
        projectId: z.string().trim().max(64).optional().describe('Must match the token-bound project when provided.'),
        taskStatus: z.enum(['pending', 'completed', 'expired']).optional().describe('Filter task inboxes by status.'),
        limit: z.number().int().min(1).max(100).default(25).describe('Default 25.'),
        offset: z.number().int().min(0).default(0).describe('Default 0.'),
      },
    },
    guard(async (args) => {
      const projectId = await client.checkedProjectId(args.projectId)
      const qs = new URLSearchParams({
        projectId,
        limit: String(args.limit),
        offset: String(args.offset),
      })
      if (args.taskStatus) qs.set('taskStatus', args.taskStatus)
      const { data } = await client.request('GET', `/inboxes?${qs.toString()}`)
      return { inboxes: data?.inboxes ?? [], limit: args.limit, offset: args.offset }
    }),
  )

  server.registerTool(
    'list_messages',
    {
      description:
        'List messages of an inbox, newest first, with built-in extraction results embedded. Pass nextCursor as before to fetch the next page. ' +
        'With filter.from/subject, only the newest 100 messages are scanned before substring-filtering — matches beyond that require paging with before. ' +
        'An empty result with a non-null nextCursor means more pages exist (do not stop on partial pages).',
      inputSchema: {
        inboxId: z.string().min(1),
        limit: z.number().int().min(1).max(100).default(25).describe('Default 25.'),
        before: z.number().int().min(0).optional().describe('Keyset cursor (received_at ms) from nextCursor — fetch the next page.'),
        filter: messageFilter.optional(),
      },
    },
    guard(async (args) => {
      const from = args.filter?.from
      const subject = args.filter?.subject
      const fetchLimit = from || subject ? 100 : args.limit
      const qs = new URLSearchParams({ limit: String(fetchLimit) })
      if (args.before !== undefined) qs.set('before', String(args.before))
      const { data } = await client.request('GET', `/inboxes/${encodeURIComponent(args.inboxId)}/messages?${qs.toString()}`)
      let messages: Array<{ from?: string; subject?: string | null }> = data?.messages ?? []
      if (from) messages = messages.filter((m) => (m.from ?? '').toLowerCase().includes(from.toLowerCase()))
      if (subject) messages = messages.filter((m) => (m.subject ?? '').toLowerCase().includes(subject.toLowerCase()))
      return { messages: messages.slice(0, args.limit), nextCursor: data?.nextCursor ?? null }
    }),
  )

  server.registerTool(
    'get_message',
    {
      description:
        'Fetch one message in full, including the structured `extracted` object and the attachment index ' +
        '(`attachments`: [{index, filename, contentType, size}], always an array). ' +
        'Download files via GET /v1/inboxes/:id/messages/:msgId/attachments/:index. Fetching marks the message as read.',
      inputSchema: {
        inboxId: z.string().min(1),
        messageId: z.string().min(1),
      },
    },
    guard(async (args) => {
      const { data, body } = await client.request(
        'GET',
        `/inboxes/${encodeURIComponent(args.inboxId)}/messages/${encodeURIComponent(args.messageId)}`,
      )
      const message = data?.message ?? null
      const attachments =
        (body as { attachments?: unknown }).attachments ?? data?.attachments ?? message?.attachments ?? []
      return {
        message,
        html: data?.html ?? null,
        htmlTruncated: data?.htmlTruncated ?? false,
        attachments,
      }
    }),
  )

  server.registerTool(
    'wait_for_code',
    {
      description:
        'Wait for a message with an extracted code/link in an inbox (long-poll, no client polling). ' +
        'Broadcast semantics: multiple concurrent waiters all match the same arriving mail. Mail held while the inbox is paused is matched too. ' +
        'First scans mail that arrived in the last 15 minutes — an already-arrived code returns immediately; otherwise parks until timeoutSec. ' +
        'fromMatch: "any" (default) matches the display From header or the SMTP envelope sender; "envelope" matches ONLY the envelope sender (unforgeable). ' +
        'Note for "envelope": ESP mail (e.g. SES) often uses a bounce address as the envelope sender, so filtering by the brand display domain will not match.',
      inputSchema: {
        inboxId: z.string().min(1),
        timeoutSec: z.number().int().min(1).max(300).default(60).describe('Default 60, max 300.'),
        filter: messageFilter.optional(),
        fromMatch: z.enum(['any', 'envelope']).default('any').describe('any (default): match display From or envelope sender; envelope: only the SMTP envelope sender.'),
      },
    },
    guard(async (args) => {
      const qs = new URLSearchParams({
        event: 'code',
        timeout: String(args.timeoutSec),
        fromMatch: args.fromMatch,
      })
      if (args.filter?.from) qs.set('from', args.filter.from)
      if (args.filter?.subject) qs.set('subject', args.filter.subject)
      const { data } = await client.request(
        'GET',
        `/inboxes/${encodeURIComponent(args.inboxId)}/wait?${qs.toString()}`,
        { timeoutMs: (args.timeoutSec + 15) * 1000 },
      )
      return data
    }),
  )

  server.registerTool(
    'await_verification',
    {
      description:
        'One-call verification loop: create an inbox, return its address, wait for a matching verification mail, return the structured result ' +
        '(extracted + actions), and optionally reclaim the inbox. Same wait path as wait_for_code (15-minute history scan + live wake-up, broadcast semantics). ' +
        'Params: timeoutSec (default 60, max 300), from/subject filters, fromMatch (any|envelope), optional localPart/domain/displayLabel, ' +
        'reclaim (default false — soft-deletes the inbox afterwards; its address enters a 7-day reuse cooldown).',
      inputSchema: {
        timeoutSec: z.number().int().min(1).max(300).default(60).describe('Default 60, max 300.'),
        from: z.string().trim().max(254).optional().describe('Case-insensitive substring match on the sender.'),
        subject: z.string().trim().max(256).optional().describe('Case-insensitive substring match on the subject.'),
        fromMatch: z.enum(['any', 'envelope']).default('any').describe('any (default) matches display From or envelope sender; envelope matches only the SMTP envelope sender.'),
        localPart: z.string().trim().toLowerCase().max(32).optional().describe('Optional exact local part; omit for a random one.'),
        domain: z.string().trim().toLowerCase().max(253).optional().describe('Optional receiving domain; defaults to the first configured domain.'),
        displayLabel: z.string().trim().max(64).optional().describe('Optional display label.'),
        reclaim: z.boolean().default(false).describe('Soft-delete the inbox after the call (default false). Address enters a 7-day cooldown.'),
      },
    },
    guard(async (args) => {
      const projectId = await client.resolveProjectId()
      const createBody: Record<string, unknown> = { projectId }
      if (args.localPart !== undefined) createBody.localPart = args.localPart
      if (args.domain !== undefined) createBody.domain = args.domain
      if (args.displayLabel !== undefined) createBody.displayLabel = args.displayLabel
      const { data: created } = await client.request('POST', '/inboxes', { body: createBody })
      const inbox = created.inbox as { id: string; address: string }

      const qs = new URLSearchParams({
        event: 'code',
        timeout: String(args.timeoutSec),
        fromMatch: args.fromMatch,
      })
      if (args.from) qs.set('from', args.from)
      if (args.subject) qs.set('subject', args.subject)
      const { data: outcome } = await client.request(
        'GET',
        `/inboxes/${encodeURIComponent(inbox.id)}/wait?${qs.toString()}`,
        { timeoutMs: (args.timeoutSec + 15) * 1000 },
      )

      const m = outcome?.message
      const message =
        outcome?.result === 'matched' && m
          ? {
              id: m.id,
              inboxId: m.inboxId,
              from: m.from,
              subject: m.subject,
              extracted: m.extracted,
              actions: (m.extracted as { actions?: unknown } | null)?.actions ?? [],
              tag: m.tag,
              receivedAt: m.receivedAt,
            }
          : null

      let reclaimed = false
      if (args.reclaim) {
        try {
          await client.request('DELETE', `/inboxes/${encodeURIComponent(inbox.id)}`)
          reclaimed = true
        } catch {
          reclaimed = false
        }
      }
      return {
        inbox: { id: inbox.id, address: inbox.address, projectId },
        result: outcome?.result,
        waitedMs: outcome?.waitedMs,
        message,
        reclaimed,
      }
    }),
  )

  server.registerTool(
    'extract_fields',
    {
      description:
        'Apply ad-hoc named regexes ({fieldName: JS regex source}) to a message body and return the first capture/match per field. ' +
        'Runs locally in this server: the message is fetched over REST and regexes are applied to its text ' +
        '(sanitized HTML stripped to text, falling back to the stored preview). 1-8 fields; patterns up to 256 chars; ' +
        'nested-quantifier patterns are rejected.',
      inputSchema: {
        inboxId: z.string().min(1),
        messageId: z.string().min(1),
        fields: fieldsRecord.describe('Field name -> regex source, e.g. {"code": "code is (\\\\d{6})"}. 1-8 fields.'),
      },
    },
    guard(async (args) => {
      const compiled = validateFields(args.fields)
      const { data } = await client.request(
        'GET',
        `/inboxes/${encodeURIComponent(args.inboxId)}/messages/${encodeURIComponent(args.messageId)}`,
      )
      const message = data?.message ?? {}
      const text =
        typeof data?.html === 'string' && data.html.length > 0
          ? stripHtmlToText(data.html)
          : (message.textPreview ?? '')
      const body = [message.subject ?? '', text].filter(Boolean).join('\n')
      const fields = applyFields(compiled, body)
      return { fields, extracted: message.extracted ?? null }
    }),
  )

  server.registerTool(
    'delete_message',
    {
      description: 'Soft-delete a message (moves it to the recycle bin).',
      inputSchema: {
        inboxId: z.string().min(1),
        messageId: z.string().min(1),
      },
    },
    guard(async (args) => {
      await client.request(
        'DELETE',
        `/inboxes/${encodeURIComponent(args.inboxId)}/messages/${encodeURIComponent(args.messageId)}`,
      )
      return { deleted: true, messageId: args.messageId }
    }),
  )

  server.registerTool(
    'delete_inbox',
    {
      description:
        'Soft-delete an inbox: it stops receiving mail and its address enters a 7-day reuse cooldown before it can be recreated.',
      inputSchema: {
        inboxId: z.string().min(1),
      },
    },
    guard(async (args) => {
      await client.request('DELETE', `/inboxes/${encodeURIComponent(args.inboxId)}`)
      return { deleted: true, inboxId: args.inboxId }
    }),
  )

  server.registerTool(
    'send_email',
    {
      description:
        'Send an outbound email from one of your inboxes. Paid plans only (free tier is rejected); per-plan daily quota applies. ' +
        'Recipient must be a valid address; the sending domain must be verified with the email provider. ' +
        'If the project requires send approval, the result reports pendingApproval instead of sending immediately.',
      inputSchema: {
        inboxId: z.string().min(1),
        to: z.string().trim().min(3).max(254).describe('Recipient email address.'),
        subject: z.string().trim().min(1).max(200),
        text: z.string().max(100_000).optional().describe('Plain-text body (used as html fallback).'),
        html: z.string().max(200_000).optional().describe('HTML body; omit to send text only.'),
      },
    },
    guard(async (args) => {
      const body: Record<string, unknown> = { to: args.to, subject: args.subject }
      if (args.text !== undefined) body.text = args.text
      if (args.html !== undefined) body.html = args.html
      const { data } = await client.request('POST', `/inboxes/${encodeURIComponent(args.inboxId)}/send`, { body })
      return data
    }),
  )

  server.registerTool(
    'manage_extract_rules',
    {
      description:
        'List, create or delete custom extraction rules for the token project. create requires a paid plan; list/delete work on every plan. ' +
        'list returns at most the first 100 rules. create: name + fields ({fieldName: JS regex source}), optional scopeInboxId/matchFrom/matchSubject; delete: ruleId.',
      inputSchema: {
        action: z.enum(['list', 'create', 'delete']),
        name: z.string().trim().min(1).max(64).optional().describe('Required for create.'),
        scopeInboxId: z.string().trim().max(64).optional().describe('Optional: restrict the rule to one inbox.'),
        matchFrom: z.string().trim().max(128).optional().describe('Optional case-insensitive substring matcher on the sender.'),
        matchSubject: z.string().trim().max(128).optional().describe('Optional case-insensitive substring matcher on the subject.'),
        fields: fieldsRecord.optional().describe('Field name -> regex source, e.g. {"code": "\\\\b\\\\d{6}\\\\b"}. 1-8 fields; required for create.'),
        ruleId: z.string().trim().min(1).max(64).optional().describe('Required for delete.'),
      },
    },
    guard(async (args) => {
      if (args.action === 'list') {
        const { data } = await client.request('GET', '/extract-rules')
        return { rules: (data?.rules ?? []).slice(0, 100) }
      }
      if (args.action === 'create') {
        if (args.name === undefined || args.fields === undefined) {
          throw new MailGlassError('validation_failed', 'name and fields are required for the create action', 400)
        }
        validateFields(args.fields)
        const projectId = await client.resolveProjectId()
        const body: Record<string, unknown> = { projectId, name: args.name, fields: args.fields }
        if (args.scopeInboxId !== undefined) body.scopeInboxId = args.scopeInboxId
        if (args.matchFrom !== undefined) body.matchFrom = args.matchFrom
        if (args.matchSubject !== undefined) body.matchSubject = args.matchSubject
        const { data } = await client.request('POST', '/extract-rules', { body })
        return { rule: data?.rule ?? data }
      }
      if (args.ruleId === undefined) {
        throw new MailGlassError('validation_failed', 'ruleId is required for the delete action', 400)
      }
      await client.request('DELETE', `/extract-rules/${encodeURIComponent(args.ruleId)}`)
      return { deleted: true, ruleId: args.ruleId }
    }),
  )

  server.registerTool(
    'manage_webhooks',
    {
      description:
        'List, create or delete webhook endpoints for the token project (endpoint count per plan). list returns at most the first 100 endpoints. ' +
        'create: https url (loopback/private/reserved hosts and unresolvable domains are rejected — SSRF defense); delete: webhookId. ' +
        'The create response contains the signing secret — shown once.',
      inputSchema: {
        action: z.enum(['list', 'create', 'delete']),
        url: z.string().trim().min(1).max(2048).optional().describe('HTTPS endpoint URL (required for create).'),
        events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).optional().describe('Defaults to all supported events.'),
        webhookId: z.string().trim().min(1).max(64).optional().describe('Required for delete.'),
      },
    },
    guard(async (args) => {
      if (args.action === 'list') {
        const { data } = await client.request('GET', '/webhooks')
        return { webhooks: (data?.webhooks ?? []).slice(0, 100) }
      }
      if (args.action === 'create') {
        if (args.url === undefined) {
          throw new MailGlassError('validation_failed', 'url is required for the create action', 400)
        }
        const projectId = await client.resolveProjectId()
        const body: Record<string, unknown> = { projectId, url: args.url }
        if (args.events !== undefined) body.events = args.events
        const { data } = await client.request('POST', '/webhooks', { body })
        const webhook = data?.webhook ?? data
        // Live API returns the one-time signing secret inside the webhook
        // object; surface it at the top level too so callers cannot miss it.
        return { webhook, secret: webhook?.secret ?? data?.secret }
      }
      if (args.webhookId === undefined) {
        throw new MailGlassError('validation_failed', 'webhookId is required for the delete action', 400)
      }
      await client.request('DELETE', `/webhooks/${encodeURIComponent(args.webhookId)}`)
      return { deleted: true, webhookId: args.webhookId }
    }),
  )

  server.registerTool(
    'translate_email',
    {
      description:
        'Translate an email into Simplified Chinese or English (on-platform Workers AI). Best effort: verification codes, URLs and addresses ' +
        'are preserved verbatim where possible. Result is cached per language; long emails may be truncated.',
      inputSchema: {
        inboxId: z.string().min(1),
        messageId: z.string().min(1),
        target: z.enum(['zh', 'en']),
      },
    },
    guard(async (args) => {
      const { data } = await client.request(
        'POST',
        `/inboxes/${encodeURIComponent(args.inboxId)}/messages/${encodeURIComponent(args.messageId)}/translate`,
        { body: { target: args.target }, timeoutMs: 40_000 },
      )
      return data
    }),
  )

  server.registerTool(
    'get_usage',
    {
      description:
        'Current project and inbox usage visible over the public REST API. Note: plan limits and monthly inbound counters are not exposed ' +
        'by the public REST API, so this returns the token-bound project and the live inbox count, and says so explicitly. ' +
        'For full plan/usage counters use the hosted MCP get_usage tool or the console.',
      inputSchema: {},
    },
    guard(async () => {
      const { data: projectsData } = await client.request('GET', '/projects')
      const projects: Array<{ id: string; isDefault?: boolean }> = projectsData?.projects ?? []
      const project = projects.find((p) => p.isDefault) ?? projects[0] ?? null
      let inboxesUsed = 0
      let offset = 0
      for (;;) {
        const { data } = await client.request('GET', `/inboxes?limit=100&offset=${offset}`)
        const page: unknown[] = data?.inboxes ?? []
        inboxesUsed += page.length
        if (page.length < 100) break
        offset += 100
        if (offset > 10_000) break
      }
      return {
        project,
        usage: { inboxesUsed },
        note:
          'Partial result: the public REST API does not expose plan limits, monthly inbound counters, or sends-today. ' +
          'Use the hosted MCP get_usage tool (https://mail.dygc.email/mcp) or the MailGlass console for full counters.',
      }
    }),
  )
}
