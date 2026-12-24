import { useEffect, useRef } from 'react'

// Cloudflare Turnstile, rendered explicitly so React controls its lifetime.
// https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/

interface TurnstileRenderOptions {
  sitekey: string
  callback: (token: string) => void
  'expired-callback'?: () => void
  'error-callback'?: () => void
  theme?: 'auto' | 'light' | 'dark'
}

interface TurnstileApi {
  render: (el: HTMLElement, options: TurnstileRenderOptions) => string
  remove: (widgetId: string) => void
  reset: (widgetId?: string) => void
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
  }
}

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
let scriptPromise: Promise<void> | null = null

function loadScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve()
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script')
      script.src = SCRIPT_SRC
      script.async = true
      script.defer = true
      script.onload = () => resolve()
      script.onerror = () => {
        scriptPromise = null
        reject(new Error('Could not load the Cloudflare bot check'))
      }
      document.head.appendChild(script)
    })
  }
  return scriptPromise
}

export function TurnstileWidget({
  siteKey,
  onToken,
  onExpire,
  onError,
  resetKey,
}: {
  siteKey: string
  onToken: (token: string) => void
  onExpire?: () => void
  onError?: (message: string) => void
  /** Change this value to get a fresh challenge (tokens are single-use). */
  resetKey?: number
}) {
  const ref = useRef<HTMLDivElement>(null)
  // Keep the latest callbacks without re-rendering the widget.
  const callbacks = useRef({ onToken, onExpire, onError })
  callbacks.current = { onToken, onExpire, onError }

  useEffect(() => {
    let widgetId: string | null = null
    let cancelled = false
    loadScript()
      .then(() => {
        if (cancelled || !ref.current || !window.turnstile) return
        widgetId = window.turnstile.render(ref.current, {
          sitekey: siteKey,
          theme: 'auto',
          callback: (token) => callbacks.current.onToken(token),
          'expired-callback': () => callbacks.current.onExpire?.(),
          'error-callback': () => callbacks.current.onError?.('The bot check failed to load. Reload the page.'),
        })
      })
      .catch((err: unknown) => {
        callbacks.current.onError?.(err instanceof Error ? err.message : 'Bot check unavailable')
      })
    return () => {
      cancelled = true
      if (widgetId && window.turnstile) window.turnstile.remove(widgetId)
    }
  }, [siteKey, resetKey])

  return <div ref={ref} className="min-h-[65px]" />
}
