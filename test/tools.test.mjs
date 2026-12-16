import { test } from 'node:test'
import assert from 'node:assert/strict'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { MailGlassClient } from '../dist/client.js'
import { registerTools } from '../dist/tools.js'
import { mockFetch, ok, err, projectsRoute } from './helpers.mjs'

async function connect(routes) {
  const { impl, calls } = mockFetch(routes)
  const server = new McpServer({ name: 'mailglass-mcp', version: '0.1.0' })
  registerTools(server, new MailGlassClient({ token: 'test-token', fetchImpl: impl }))
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return { client, calls }
}

function parse(result) {
  return JSON.parse(result.content[0].text)
}

test('tools/list exposes exactly the 14 MailGlass tools', async () => {
  const { client } = await connect([projectsRoute])
  const { tools } = await client.listTools()
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    [
      'await_verification',
      'create_inboxes',
      'delete_inbox',
      'delete_message',
      'extract_fields',
      'get_message',
      'get_usage',
      'list_inboxes',
      'list_messages',
      'manage_extract_rules',
      'manage_webhooks',
      'send_email',
      'translate_email',
      'wait_for_code',
    ],
  )
})

test('create_inboxes single: resolves project, posts body, wraps result', async () => {
  const { client, calls } = await connect([
    projectsRoute,
    {
      method: 'POST',
      match: (u) => u.endsWith('/v1/inboxes'),
      respond: () => ok({ inbox: { id: 'inx_1', address: 'signup@dygc.email', projectId: 'prj_test1' } }),
    },
  ])
  const out = parse(await client.callTool({ name: 'create_inboxes', arguments: { localPart: 'signup' } }))
  assert.equal(out.inboxes[0].address, 'signup@dygc.email')
  assert.deepEqual(out.errors, [])
  const post = calls.find((c) => c.method === 'POST')
  assert.equal(post.body.projectId, 'prj_test1')
  assert.equal(post.body.localPart, 'signup')
})

test('create_inboxes batch: maps per-item results into inboxes/errors', async () => {
  const { client } = await connect([
    projectsRoute,
    {
      method: 'POST',
      match: (u) => u.endsWith('/v1/inboxes/batch'),
      respond: () =>
        ok({
          results: [
            { ok: true, inbox: { id: 'inx_1', address: 'a@dygc.email' } },
            { ok: false, error: 'conflict' },
          ],
        }),
    },
  ])
  const out = parse(await client.callTool({ name: 'create_inboxes', arguments: { count: 2 } }))
  assert.equal(out.inboxes.length, 1)
  assert.deepEqual(out.errors, ['conflict'])
})

test('create_inboxes rejects task params with count > 1', async () => {
  const { client } = await connect([projectsRoute])
  const res = await client.callTool({ name: 'create_inboxes', arguments: { count: 2, taskTtlSec: 600 } })
  assert.equal(res.isError, true)
  assert.match(res.content[0].text, /Task parameters require count = 1/)
})

test('wait_for_code builds the REST long-poll query', async () => {
  const { client, calls } = await connect([
    {
      method: 'GET',
      match: (u) => u.includes('/wait?'),
      respond: () =>
        ok({
          result: 'matched',
          waitedMs: 12,
          message: { id: 'msg_1', extracted: { found: true, type: 'otp', code: '853347' } },
        }),
    },
  ])
  const out = parse(
    await client.callTool({
      name: 'wait_for_code',
      arguments: { inboxId: 'inx_1', timeoutSec: 30, filter: { from: 'noreply@example.com' }, fromMatch: 'envelope' },
    }),
  )
  assert.equal(out.message.extracted.code, '853347')
  const url = calls[0].url
  assert.match(url, /event=code/)
  assert.match(url, /timeout=30/)
  assert.match(url, /fromMatch=envelope/)
  assert.match(url, /from=noreply%40example\.com/)
})

test('await_verification: create -> wait -> reclaim, hosted result shape', async () => {
  const { client, calls } = await connect([
    projectsRoute,
    {
      method: 'POST',
      match: (u) => u.endsWith('/v1/inboxes'),
      respond: () => ok({ inbox: { id: 'inx_9', address: 'tmp@dygc.email', projectId: 'prj_test1' } }),
    },
    {
      method: 'GET',
      match: (u) => u.includes('/wait?'),
      respond: () =>
        ok({
          result: 'matched',
          waitedMs: 5,
          message: {
            id: 'msg_9',
            inboxId: 'inx_9',
            from: 'noreply@example.com',
            subject: 'Code',
            extracted: { found: true, type: 'otp', code: '111222', actions: [{ type: 'otp', code: '111222' }] },
            tag: null,
            receivedAt: 123,
          },
        }),
    },
    { method: 'DELETE', match: (u) => u.endsWith('/v1/inboxes/inx_9'), respond: () => ok({ deleted: true }) },
  ])
  const out = parse(await client.callTool({ name: 'await_verification', arguments: { reclaim: true, timeoutSec: 10 } }))
  assert.equal(out.inbox.address, 'tmp@dygc.email')
  assert.equal(out.result, 'matched')
  assert.equal(out.message.extracted.code, '111222')
  assert.equal(out.message.actions[0].type, 'otp')
  assert.equal(out.reclaimed, true)
  assert.ok(calls.some((c) => c.method === 'DELETE'))
})

test('list_messages applies from/subject substring filter client-side', async () => {
  const { client } = await connect([
    {
      method: 'GET',
      match: (u) => u.includes('/messages?'),
      respond: () =>
        ok({
          messages: [
            { id: 'm1', from: 'noreply@example.com', subject: 'Your code' },
            { id: 'm2', from: 'news@other.com', subject: 'Weekly digest' },
          ],
          nextCursor: null,
        }),
    },
  ])
  const out = parse(
    await client.callTool({ name: 'list_messages', arguments: { inboxId: 'inx_1', filter: { from: 'EXAMPLE.com' } } }),
  )
  assert.deepEqual(out.messages.map((m) => m.id), ['m1'])
})

test('extract_fields fetches the message and applies regexes locally', async () => {
  const { client } = await connect([
    {
      method: 'GET',
      match: (u) => u.endsWith('/v1/inboxes/inx_1/messages/msg_1'),
      respond: () =>
        ok({
          message: { id: 'msg_1', subject: 'Verify', textPreview: '', extracted: { found: true, type: 'otp', code: '853347' } },
          html: '<p>Your code is <b>853347</b></p>',
          htmlTruncated: false,
        }),
    },
  ])
  const out = parse(
    await client.callTool({
      name: 'extract_fields',
      arguments: { inboxId: 'inx_1', messageId: 'msg_1', fields: { code: 'code is (\\d{6})' } },
    }),
  )
  assert.equal(out.fields.code, '853347')
  assert.equal(out.extracted.code, '853347')
})

test('API errors surface as isError tool results with the server message', async () => {
  const { client } = await connect([
    { method: 'GET', match: (u) => u.includes('/messages'), respond: () => err(404, 'not_found', 'Inbox not found') },
  ])
  const res = await client.callTool({ name: 'list_messages', arguments: { inboxId: 'nope' } })
  assert.equal(res.isError, true)
  assert.match(res.content[0].text, /Inbox not found/)
})

test('get_usage returns project + inbox count with an explicit partial note', async () => {
  const { client } = await connect([
    projectsRoute,
    {
      method: 'GET',
      match: (u) => u.includes('/v1/inboxes?'),
      respond: () => ok({ inboxes: [{ id: 'a' }, { id: 'b' }] }),
    },
  ])
  const out = parse(await client.callTool({ name: 'get_usage', arguments: {} }))
  assert.equal(out.project.id, 'prj_test1')
  assert.equal(out.usage.inboxesUsed, 2)
  assert.match(out.note, /does not expose plan limits/)
})

test('manage_webhooks create returns webhook + one-time secret', async () => {
  const { client } = await connect([
    projectsRoute,
    {
      method: 'POST',
      match: (u) => u.endsWith('/v1/webhooks'),
      respond: () => ok({ webhook: { id: 'wh_1', url: 'https://example.com/hook', secret: 'whsec_test' } }),
    },
  ])
  const out = parse(
    await client.callTool({ name: 'manage_webhooks', arguments: { action: 'create', url: 'https://example.com/hook' } }),
  )
  assert.equal(out.webhook.id, 'wh_1')
  assert.equal(out.secret, 'whsec_test')
})

test('manage_extract_rules create validates fields before calling the API', async () => {
  const { client, calls } = await connect([projectsRoute])
  const res = await client.callTool({
    name: 'manage_extract_rules',
    arguments: { action: 'create', name: 'bad', fields: { x: '(a+)+' } },
  })
  assert.equal(res.isError, true)
  assert.match(res.content[0].text, /nested quantifier/)
  assert.equal(calls.length, 0)
})
