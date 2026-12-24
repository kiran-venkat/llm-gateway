import type { WakeState } from '@/lib/use-server-awake'

export function WakingScreen({ state, elapsedS, onRetry }: { state: WakeState; elapsedS: number; onRetry: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background">
      <div className="max-w-sm w-full px-8 text-center space-y-4" role="status" aria-live="polite">
        {state === 'failed' ? (
          <>
            <h2 className="text-lg font-semibold">The server didn’t wake up</h2>
            <p className="text-sm text-muted-foreground">
              Free hosting can take a little longer now and then. Try again, or come back in a few minutes.
            </p>
            <button
              onClick={onRetry}
              className="inline-flex h-9 items-center rounded-md border px-4 text-sm font-medium hover:bg-muted transition-colors"
            >
              Try again
            </button>
          </>
        ) : (
          <>
            <div className="mx-auto h-8 w-8 rounded-full border-2 border-muted border-t-foreground animate-spin" aria-hidden="true" />
            <h2 className="text-lg font-semibold">Waking the server</h2>
            <p className="text-sm text-muted-foreground">
              Free hosting sleeps when idle, so the first visit takes about a minute.
            </p>
            <p className="text-xs text-muted-foreground tabular-nums">{elapsedS}s</p>
          </>
        )}
      </div>
    </div>
  )
}
