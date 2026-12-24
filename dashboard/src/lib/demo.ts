// Public demo session: POST /api/v1/demo/session (no auth, Cloudflare
// Turnstile), plus friendly wording for the errors a demo visitor can hit.

const apiUrl = import.meta.env.VITE_API_URL as string
const DEMO_STORAGE = 'lgk_demo_session'

export interface DemoLimits {
  rpm: number
  tpm: number
  maxTokens: number
  models: string[]
}

/** What the dashboard keeps about a demo session (never the key itself). */
export interface DemoSession {
  tenantId: string
  expiresAt: string
  credits: string
  limits: DemoLimits
}

interface DemoSessionResponse extends DemoSession {
  apiKey: string
}

/** A non-2xx response from the gateway, with its JSON error body if any. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string | undefined
  readonly body: Record<string, unknown> | undefined

  constructor(status: number, body: Record<string, unknown> | undefined, fallback: string) {
    const message = typeof body?.message === 'string' ? body.message : fallback
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
    this.code =
      typeof body?.error === 'string'
        ? body.error
        : typeof body?.code === 'string'
          ? body.code
          : undefined
  }
}

/** Parse a fetch Response that is not ok into an ApiError. */
export async function apiErrorFrom(res: Response): Promise<ApiError> {
  const text = await res.text()
  let body: Record<string, unknown> | undefined
  try {
    body = JSON.parse(text) as Record<string, unknown>
  } catch {
    body = undefined
  }
  return new ApiError(res.status, body, `HTTP ${res.status}: ${text.slice(0, 200)}`)
}

export async function createDemoSession(
  turnstileToken: string,
): Promise<{ apiKey: string; session: DemoSession }> {
  const res = await fetch(`${apiUrl}/api/v1/demo/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turnstileToken }),
  })
  if (!res.ok) throw await apiErrorFrom(res)
  const { apiKey, ...session } = (await res.json()) as DemoSessionResponse
  return { apiKey, session }
}

export function getStoredDemoSession(): DemoSession | null {
  const raw = localStorage.getItem(DEMO_STORAGE)
  if (!raw) return null
  try {
    return JSON.parse(raw) as DemoSession
  } catch {
    return null
  }
}

export function setStoredDemoSession(session: DemoSession): void {
  localStorage.setItem(DEMO_STORAGE, JSON.stringify(session))
}

export function clearStoredDemoSession(): void {
  localStorage.removeItem(DEMO_STORAGE)
}

/** Wording for errors from the session endpoint. */
export function demoSessionErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'demo_ip_limit':
      case 'demo_daily_limit':
        return err.message
      case 'demo_disabled':
        return 'The live demo is paused right now. Please try again later.'
      case 'bot_check_failed':
        return 'The bot check did not pass. Please try again.'
      case 'bot_check_unavailable':
        return 'The bot check could not be completed. Please try again in a moment.'
    }
    if (err.status === 404) return 'The live demo is not enabled on this server.'
    return err.message
  }
  if (err instanceof TypeError) {
    return 'Could not reach the server. It may still be waking up; try again in a moment.'
  }
  return err instanceof Error ? err.message : 'Something went wrong.'
}

/**
 * Wording for errors from the gateway itself (/v1/chat/completions). The 402
 * is the point of the demo: the prepaid wallet ran dry and the gateway
 * refused the call before it reached the model.
 */
export function gatewayErrorMessage(status: number, code: string | undefined, message: string): string {
  if (status === 402) {
    return (
      'Out of demo credits. That’s the billing engine working: every request reserves credits ' +
      'before it reaches the model, and this wallet is now empty, so the gateway refused the call. ' +
      'Sign out and start a new demo session to keep going.'
    )
  }
  if (status === 429) {
    if (code === 'rate_limit_exceeded') {
      return 'Slow down: this demo key allows only a few requests a minute. Wait a moment and try again.'
    }
    return 'The model’s free tier is busy right now (rate limited upstream). Try again in a minute.'
  }
  if (status === 503) {
    return 'The model provider is unavailable right now. Try again shortly.'
  }
  if (status === 403 && code === 'model_not_allowed') return message
  if (status === 401) return 'Your key has expired or is invalid. Sign out and start a new session.'
  return message
}
