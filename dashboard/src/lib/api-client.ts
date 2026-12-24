import axios from 'axios'
import { apiErrorFrom } from '@/lib/demo'

const API_KEY_STORAGE = 'lgk_api_key'
const apiUrl = import.meta.env.VITE_API_URL as string

// ---------- axios instance ----------

const api = axios.create({ baseURL: apiUrl })

api.interceptors.request.use((config) => {
  const key = localStorage.getItem(API_KEY_STORAGE)
  if (key) config.headers['Authorization'] = `Bearer ${key}`
  return config
})

api.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err.response?.status === 401) {
      localStorage.removeItem(API_KEY_STORAGE)
      window.dispatchEvent(new Event('lgk:unauthorized'))
    }
    return Promise.reject(err)
  },
)

// ---------- key helpers ----------

export function getStoredApiKey(): string | null {
  return localStorage.getItem(API_KEY_STORAGE)
}

export function setStoredApiKey(key: string): void {
  localStorage.setItem(API_KEY_STORAGE, key)
}

export function clearStoredApiKey(): void {
  localStorage.removeItem(API_KEY_STORAGE)
}

// ---------- response types ----------

// Actual shape from GET /api/v1/analytics/usage
export interface UsagePoint {
  date: string
  requests: number
  tokens: number
  cost_usd: number
  cache_hits: number
  errors: number
  avg_latency_ms: number
}

export interface UsageTotals {
  requests: number
  tokens: number
  cost_usd: number
  cache_hits: number
  cache_hit_rate: number
  avg_latency_ms: number
  errors: number
}

export interface UsageResponse {
  period: { start: string; end: string }
  granularity: string
  totals: UsageTotals
  series: UsagePoint[]
}

export interface CostByProvider {
  provider: string
  cost_usd: number
  pct: number
}

export interface CostResponse {
  total_cost_usd: number
  by_provider: CostByProvider[]
  period?: { start: string; end: string }
}

// Actual shape from GET /api/v1/analytics/requests — camelCase from Prisma
export interface RequestEntry {
  id: string
  provider: string
  model: string
  requestedModel: string
  status: string
  cacheHit: boolean
  cacheType: string | null
  promptTokens: number | null
  completionTokens: number | null
  costUsd: number | null
  latencyMs: number | null
  ttfbMs: number | null
  errorCode: string | null
  stream: boolean
  createdAt: string
}

export interface RequestsResponse {
  data: RequestEntry[]
  total: number
  page: number
  limit: number
  pages: number
}

export interface CacheStats {
  total_hits: number
  hit_rate: number
  cost_saved_usd: number
  top_entries: { hash: string; hit_count: number; cost_saved: number }[]
}

// Actual shape from GET /api/v1/keys
export interface ApiKey {
  id: string
  name: string | null
  key_prefix: string
  is_active: boolean
  last_used_at: string | null
  expires_at: string | null
  created_at: string
}

export interface ApiKeyCreated extends ApiKey {
  key: string
}

// Actual shape from GET /api/v1/providers
export interface ProviderConfig {
  id: string
  provider: string
  is_active: boolean
  rate_limit_rpm: number | null
  rate_limit_tpm: number | null
  monthly_spend_limit_usd: number | null
  created_at: string
}

// Actual shape from GET /api/v1/providers/status
export interface ProviderStatus {
  provider: string
  status: 'active' | 'degraded' | 'down'
  latencyMs: number
  error?: string
}

export interface ProviderStatusResponse {
  providers: ProviderStatus[]
  cached: boolean
  checkedAt: string
}

// ---------- analytics ----------

export interface UsageParams {
  start: string
  end: string
  granularity?: 'day' | 'hour'
  provider?: string
  model?: string
}

export const getUsage = (params: UsageParams) =>
  api.get<UsageResponse>('/api/v1/analytics/usage', { params })

export const getCost = (params: { start: string; end: string }) =>
  api.get<CostResponse>('/api/v1/analytics/cost', { params })

export const getRequests = (params: {
  page?: number
  limit?: number
  provider?: string
  status?: string
  start?: string
  end?: string
}) => api.get<RequestsResponse>('/api/v1/analytics/requests', { params })

export const getCacheStats = (params: { start: string; end: string }) =>
  api.get<CacheStats>('/api/v1/analytics/cache', { params })

// ---------- keys ----------

export const getKeys = () => api.get<ApiKey[]>('/api/v1/keys')

export const createKey = (data: { name?: string }) =>
  api.post<ApiKeyCreated>('/api/v1/keys', data)

export const deleteKey = (id: string) =>
  api.delete<void>(`/api/v1/keys/${id}`)

// ---------- providers ----------

export const getProviders = () =>
  api.get<ProviderConfig[]>('/api/v1/providers')

export const upsertProvider = (data: {
  provider: string
  api_key: string
  rate_limit_rpm?: number
  rate_limit_tpm?: number
  monthly_spend_limit_usd?: number
}) => api.post<ProviderConfig>('/api/v1/providers', data)

export const deleteProvider = (id: string) =>
  api.delete<void>(`/api/v1/providers/${id}`)

export const getProviderStatus = () =>
  api.get<ProviderStatusResponse>('/api/v1/providers/status')

// ---------- billing ----------

// Actual shape from GET /api/v1/billing/wallet (credits as decimal strings)
export interface Wallet {
  mode: 'prepaid' | 'postpaid'
  available: string
  reserved: string
  min_balance: string | null
  spendable: string
  currency: 'credits'
  usd_per_credit: string
}

export const getWallet = () => api.get<Wallet>('/api/v1/billing/wallet')

/** Ask the demo banner to re-read the wallet (after a request settles). */
export function requestWalletRefresh(): void {
  window.dispatchEvent(new Event('lgk:wallet-refresh'))
}

// ---------- non-streaming completion ----------

export const completeChat = (body: object) =>
  api.post<{
    id: string
    choices: { message: { role: string; content: string } }[]
    usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
  }>('/v1/chat/completions', body)

// ---------- streaming ----------

export interface StreamResult {
  stream: AsyncIterable<string>
  headers: Record<string, string>
}

export async function streamCompletion(
  apiKey: string,
  body: object,
): Promise<StreamResult> {
  const res = await fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ ...body, stream: true }),
  })

  if (!res.ok) {
    if (res.status === 401) {
      localStorage.removeItem(API_KEY_STORAGE)
      window.dispatchEvent(new Event('lgk:unauthorized'))
    }
    throw await apiErrorFrom(res)
  }

  // Capture headers before consuming the body
  const headers: Record<string, string> = {}
  res.headers.forEach((value, key) => {
    headers[key] = value
  })

  async function* generate(): AsyncGenerator<string> {
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue
        const data = line.slice(6).trim()
        if (data === '[DONE]') return

        try {
          const chunk = JSON.parse(data) as {
            choices?: { delta?: { content?: string }; error?: boolean }[]
            error?: boolean
          }
          if (chunk.error || chunk.choices?.[0]?.error) {
            throw new Error('Stream error from provider')
          }
          const content = chunk.choices?.[0]?.delta?.content
          if (content) yield content
        } catch (e) {
          if (e instanceof SyntaxError) continue
          throw e
        }
      }
    }
  }

  return { stream: generate(), headers }
}
