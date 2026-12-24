import { useEffect, useState } from 'react'
import { getWallet } from '@/lib/api-client'
import type { DemoSession } from '@/lib/demo'

function formatRemaining(ms: number): string {
  if (ms <= 0) return 'expired'
  const totalS = Math.floor(ms / 1000)
  const m = Math.floor(totalS / 60)
  const s = totalS % 60
  return `${m}:${s.toString().padStart(2, '0')}`
}

/** Trim "9.123456" to two decimals for display. */
function formatCredits(value: string): string {
  const n = Number(value)
  return Number.isFinite(n) ? n.toFixed(2) : value
}

/**
 * Strip above the pages during a demo session: credits left (from the
 * tenant's own wallet), time left on the key, and the demo's limits.
 */
export function DemoBanner({ session, onExpired }: { session: DemoSession; onExpired: () => void }) {
  const [now, setNow] = useState(() => Date.now())
  const [spendable, setSpendable] = useState<string>(session.credits)

  const remainingMs = Date.parse(session.expiresAt) - now

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [])

  useEffect(() => {
    if (remainingMs <= 0) onExpired()
  }, [remainingMs, onExpired])

  useEffect(() => {
    let cancelled = false
    const refresh = () => {
      getWallet()
        .then((res) => {
          if (!cancelled) setSpendable(res.data.spendable)
        })
        .catch(() => {
          // best effort; the playground shows real errors
        })
    }
    refresh()
    const poll = setInterval(refresh, 20_000)
    // Settlement happens just after the response, so re-read shortly after.
    const onRefresh = () => setTimeout(refresh, 1500)
    window.addEventListener('lgk:wallet-refresh', onRefresh)
    return () => {
      cancelled = true
      clearInterval(poll)
      window.removeEventListener('lgk:wallet-refresh', onRefresh)
    }
  }, [session.tenantId])

  return (
    <div className="shrink-0 border-b bg-amber-50 text-amber-950 dark:bg-amber-950 dark:text-amber-100">
      <div className="max-w-[1160px] mx-auto px-5 py-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
        <span className="font-medium">Live demo session</span>
        <span>
          Credits left: <span className="font-mono tabular-nums">{formatCredits(spendable)}</span> of{' '}
          <span className="font-mono tabular-nums">{formatCredits(session.credits)}</span>
        </span>
        <span>
          Key expires in <span className="font-mono tabular-nums">{formatRemaining(remainingMs)}</span>
        </span>
        <span className="text-amber-800 dark:text-amber-300">
          {session.limits.models.join(', ')} · {session.limits.rpm} requests/min · max {session.limits.maxTokens}{' '}
          tokens
        </span>
        <span className="text-amber-800 dark:text-amber-300">
          Runs on Gemini’s free tier: don’t enter personal details.
        </span>
      </div>
    </div>
  )
}
