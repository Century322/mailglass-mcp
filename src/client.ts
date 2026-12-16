/**
 * Minimal MailGlass REST client.
 *
 * Talks to the public /v1 API (https://mail.dygc.email/v1) with a Bearer
 * token taken from the MAILGLASS_API_TOKEN environment variable. The token
 * is never logged and never written to disk by this package.
 */

export interface MailGlassClientOptions {
  /** API token; defaults to process.env.MAILGLASS_API_TOKEN. */
  token?: string
  /** Service origin; defaults to process.env.MAILGLASS_BASE_URL or https://mail.dygc.email. */
  baseUrl?: string
  /** Project override; defaults to process.env.MAILGLASS_PROJECT_ID, else resolved via GET /v1/projects. */
  projectId?: string
  /** Injectable fetch (used by tests). */
  fetchImpl?: typeof fetch
}

export class MailGlassError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'MailGlassError'
    this.code = code
    this.status = status
  }
}

interface Envelope {
  ok: boolean
  data?: unknown
  error?: { code?: string; message?: string; details?: unknown }
  [key: string]: unknown
}

const DEFAULT_BASE_URL = 'https://mail.dygc.email'
const DEFAULT_TIMEOUT_MS = 30_000

export class MailGlassClient {
  private readonly token: string | undefined
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private projectIdPromise: Promise<string> | null = null
  private readonly projectIdOverride: string | undefined

  constructor(options: MailGlassClientOptions = {}) {
    this.token = options.token ?? process.env.MAILGLASS_API_TOKEN
    const rawBase = options.baseUrl ?? process.env.MAILGLASS_BASE_URL ?? DEFAULT_BASE_URL
    this.baseUrl = rawBase.replace(/\/+$/, '')
    this.projectIdOverride = options.projectId ?? process.env.MAILGLASS_PROJECT_ID
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  get hasToken(): boolean {
    return typeof this.token === 'string' && this.token.length > 0
  }

  private requireToken(): string {
    if (!this.hasToken) {
      throw new MailGlassError(
        'missing_token',
        'MAILGLASS_API_TOKEN is not set. Create a token in the MailGlass console (API Tokens page) ' +
          'or via POST /v1/onboard, then set MAILGLASS_API_TOKEN in this MCP server\'s env.',
        0,
      )
    }
    return this.token as string
  }

  /**
   * Perform one API request and unwrap the { ok, data } envelope.
   * Returns { data, body } where body is the full parsed response (some
   * endpoints carry sibling fields next to `data`, e.g. attachments).
   */
  async request(
    method: string,
    path: string,
    init: { body?: unknown; timeoutMs?: number } = {},
  ): Promise<{ data: any; body: Envelope }> {
    const token = this.requireToken()
    const url = `${this.baseUrl}/v1${path}`
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'mailglass-mcp/0.1.0',
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(init.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      throw new MailGlassError('network_error', `Request to MailGlass failed (${method} ${path}): ${message}`, 0)
    }

    const text = await response.text()
    let parsed: Envelope | null = null
    try {
      parsed = JSON.parse(text) as Envelope
    } catch {
      // fall through to the non-JSON error below
    }
    if (!parsed || typeof parsed.ok !== 'boolean') {
      throw new MailGlassError(
        'bad_response',
        `MailGlass returned a non-JSON response (HTTP ${response.status}) for ${method} ${path}.`,
        response.status,
      )
    }
    if (!parsed.ok) {
      const code = parsed.error?.code ?? 'internal_error'
      const message = parsed.error?.message ?? `MailGlass request failed (HTTP ${response.status})`
      throw new MailGlassError(code, `${message} [${code}, HTTP ${response.status}]`, response.status)
    }
    return { data: parsed.data, body: parsed }
  }

  /** Resolve the token-bound project id (cached). */
  async resolveProjectId(): Promise<string> {
    if (this.projectIdOverride) return this.projectIdOverride
    if (!this.projectIdPromise) {
      this.projectIdPromise = (async () => {
        const { data } = await this.request('GET', '/projects')
        const projects: Array<{ id: string; isDefault?: boolean }> = data?.projects ?? []
        if (projects.length === 0) {
          throw new MailGlassError(
            'no_project',
            'No project is visible to this token. Create a project in the MailGlass console, or set MAILGLASS_PROJECT_ID.',
            0,
          )
        }
        const chosen = projects.find((p) => p.isDefault) ?? projects[0]
        return chosen.id
      })()
    }
    return this.projectIdPromise
  }

  /** Mirror the hosted MCP: an explicit projectId must equal the token-bound project. */
  async checkedProjectId(explicit?: string): Promise<string> {
    const bound = await this.resolveProjectId()
    if (explicit !== undefined && explicit !== bound) {
      throw new MailGlassError('forbidden', 'projectId does not match the token-bound project', 403)
    }
    return bound
  }
}
