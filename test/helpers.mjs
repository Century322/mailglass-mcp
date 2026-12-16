// Shared mock-fetch helpers for tests. No network, no real tokens.
export function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

export function ok(data, extra = {}) {
  return jsonResponse(200, { ok: true, data, ...extra })
}

export function err(status, code, message) {
  return jsonResponse(status, { ok: false, error: { code, message } })
}

/** Build a fetch mock from a route table: [{method, match(url)->bool, respond(url, init)}] */
export function mockFetch(routes) {
  const calls = []
  const impl = async (url, init = {}) => {
    const u = String(url)
    const method = init.method ?? 'GET'
    calls.push({ url: u, method, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers })
    for (const r of routes) {
      if (r.method === method && r.match(u)) return r.respond(u, init)
    }
    return err(404, 'not_found', `no mock route for ${method} ${u}`)
  }
  return { impl, calls }
}

export const projectsRoute = {
  method: 'GET',
  match: (u) => u.endsWith('/v1/projects'),
  respond: () => ok({ projects: [{ id: 'prj_test1', name: 'Default', isDefault: true }] }),
}
