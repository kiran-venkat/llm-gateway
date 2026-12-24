import { useCallback, useEffect, useState } from 'react'

const apiUrl = import.meta.env.VITE_API_URL as string

/** Free hosting sleeps after 15 idle minutes and takes about a minute to wake. */
const WAKE_TIMEOUT_MS = 90_000
const ATTEMPT_TIMEOUT_MS = 10_000
const RETRY_DELAY_MS = 3_000

export type WakeState = 'waking' | 'awake' | 'failed'

/**
 * Ping GET /health until it answers or ~90 s pass. The first request to a
 * sleeping free instance can hang until it boots, so each attempt has its own
 * timeout and the loop retries.
 */
export function useServerAwake(): { state: WakeState; elapsedS: number; retry: () => void } {
  const [state, setState] = useState<WakeState>('waking')
  const [elapsedS, setElapsedS] = useState(0)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    const started = Date.now()
    setState('waking')
    setElapsedS(0)
    const tick = setInterval(() => setElapsedS(Math.floor((Date.now() - started) / 1000)), 1000)

    async function poll() {
      while (!cancelled && Date.now() - started < WAKE_TIMEOUT_MS) {
        try {
          const res = await fetch(`${apiUrl}/health`, {
            signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
            cache: 'no-store',
          })
          if (res.ok) {
            if (!cancelled) setState('awake')
            return
          }
        } catch {
          // asleep, booting or offline: try again
        }
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
      }
      if (!cancelled) setState('failed')
    }
    void poll()

    return () => {
      cancelled = true
      clearInterval(tick)
    }
  }, [attempt])

  const retry = useCallback(() => setAttempt((a) => a + 1), [])
  return { state, elapsedS, retry }
}

