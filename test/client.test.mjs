import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MailGlassClient, MailGlassError } from '../dist/client.js'
import { mockFetch, ok, err, projectsRoute, jsonResponse } from './helpers.mjs'

test('missing token produces a clear missing_token error', async () => {
  const client = new MailGlassClient({ token: '', fetchImpl: async () => ok({}) })
  await assert.rejects(client.request('GET', '/projects'), (e) => {
    assert.equal(e.code, 'missing_token')
    assert.match(e.message, /MAILGLASS_API_TOKEN is not set/)
    return true
  })
})

test('envelope unwrap returns data and sends bearer auth', async () => {
  const { impl, calls } = mockFetch([projectsRoute])
  const client = new MailGlassClient({ token: 'test-token', fetchImpl: impl })
  const { data } = await client.request('GET', '/projects')
  assert.equal(data.projects[0].id, 'prj_test1')
  assert.equal(calls[0].headers.Authorization, 'Bearer test-token')
})

test('API error envelope maps to MailGlassError with code and status', async () => {
  const { impl } = mockFetch([
    { method: 'GET', match: (u) => u.includes('/messages'), respond: () => err(404, 'not_found', 'Inbox not found') },
  ])
  const client = new MailGlassClient({ token: 't', fetchImpl: impl })
  await assert.rejects(client.request('GET', '/inboxes/x/messages'), (e) => {
    assert.ok(e instanceof MailGlassError)
    assert.equal(e.code, 'not_found')
    assert.equal(e.status, 404)
    assert.match(e.message, /Inbox not found/)
    return true
  })
})

test('non-JSON response is a bad_response error', async () => {
  const client = new MailGlassClient({
    token: 't',
    fetchImpl: async () => new Response('<html>oops</html>', { status: 502 }),
  })
  await assert.rejects(client.request('GET', '/projects'), (e) => e.code === 'bad_response' && e.status === 502)
})

test('resolveProjectId picks the default project and caches', async () => {
  const { impl, calls } = mockFetch([projectsRoute])
  const client = new MailGlassClient({ token: 't', fetchImpl: impl })
  assert.equal(await client.resolveProjectId(), 'prj_test1')
  assert.equal(await client.resolveProjectId(), 'prj_test1')
  assert.equal(calls.filter((c) => c.url.endsWith('/v1/projects')).length, 1)
})

test('checkedProjectId rejects a mismatched explicit projectId', async () => {
  const { impl } = mockFetch([projectsRoute])
  const client = new MailGlassClient({ token: 't', fetchImpl: impl })
  await assert.rejects(client.checkedProjectId('prj_other'), /does not match the token-bound project/)
  assert.equal(await client.checkedProjectId('prj_test1'), 'prj_test1')
})

test('base URL override and trailing-slash trimming', async () => {
  const { impl, calls } = mockFetch([
    { method: 'GET', match: (u) => u === 'https://example.test/v1/projects', respond: () => ok({ projects: [] }) },
  ])
  const client = new MailGlassClient({ token: 't', baseUrl: 'https://example.test/', fetchImpl: impl })
  await client.request('GET', '/projects')
  assert.equal(calls[0].url, 'https://example.test/v1/projects')
})

test('jsonResponse helper sanity (unused import guard)', () => {
  assert.equal(typeof jsonResponse, 'function')
})
