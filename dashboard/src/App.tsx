import { useState, useEffect, useCallback } from 'react'
import {
  TerminalSquare,
  BarChart2,
  List,
  DollarSign,
  Key,
  Server,
  Settings,
  LogOut,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { getStoredApiKey, setStoredApiKey, clearStoredApiKey } from '@/lib/api-client'
import {
  clearStoredDemoSession,
  createDemoSession,
  demoSessionErrorMessage,
  getStoredDemoSession,
  setStoredDemoSession,
  type DemoSession,
} from '@/lib/demo'
import { TurnstileWidget } from '@/components/TurnstileWidget'
import { WakingScreen } from '@/components/WakingScreen'
import { useServerAwake } from '@/lib/use-server-awake'
import { DemoBanner } from '@/components/DemoBanner'
import PlaygroundPage from '@/pages/PlaygroundPage'
import UsagePage from '@/pages/UsagePage'
import RequestLogPage from '@/pages/RequestLogPage'
import CostPage from '@/pages/CostPage'
import ApiKeysPage from '@/pages/ApiKeysPage'
import ProvidersPage from '@/pages/ProvidersPage'
import SettingsPage from '@/pages/SettingsPage'

type Page = 'playground' | 'usage' | 'requests' | 'cost' | 'keys' | 'providers' | 'settings'

const NAV: { id: Page; label: string; Icon: React.ElementType }[] = [
  { id: 'playground', label: 'Playground', Icon: TerminalSquare },
  { id: 'usage', label: 'Usage', Icon: BarChart2 },
  { id: 'requests', label: 'Request Log', Icon: List },
  { id: 'cost', label: 'Cost', Icon: DollarSign },
  { id: 'keys', label: 'API Keys', Icon: Key },
  { id: 'providers', label: 'Providers', Icon: Server },
  { id: 'settings', label: 'Settings', Icon: Settings },
]

const TURNSTILE_SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY

/**
 * "Try the live demo": Turnstile → POST /api/v1/demo/session → a fresh demo
 * tenant with a short-lived key and a small prepaid credit grant.
 */
function TryDemo({ siteKey, onSession }: { siteKey: string; onSession: (key: string, s: DemoSession) => void }) {
  const [token, setToken] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [resetKey, setResetKey] = useState(0)

  async function start() {
    if (!token) return
    setBusy(true)
    setError(null)
    try {
      const { apiKey, session } = await createDemoSession(token)
      onSession(apiKey, session)
    } catch (err) {
      setError(demoSessionErrorMessage(err))
      // Turnstile tokens are single-use: get a fresh challenge.
      setToken(null)
      setResetKey((k) => k + 1)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <div>
        <h2 className="text-lg font-semibold">Try the live demo</h2>
        <p className="text-sm text-muted-foreground mt-1">
          You get your own throwaway tenant: a 30-minute key, a few credits on a prepaid wallet and a Gemini
          model. Watch the credits drain; when they run out the gateway answers 402.
        </p>
      </div>
      <TurnstileWidget
        siteKey={siteKey}
        resetKey={resetKey}
        onToken={setToken}
        onExpire={() => setToken(null)}
        onError={setError}
      />
      <Button type="button" className="w-full" disabled={!token || busy} onClick={start}>
        {busy ? 'Creating your demo tenant…' : 'Start demo session'}
      </Button>
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
    </div>
  )
}

function ApiKeyModal({
  onSave,
  onDemo,
}: {
  onSave: (key: string) => void
  onDemo: (key: string, session: DemoSession) => void
}) {
  const [value, setValue] = useState('')

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const trimmed = value.trim()
    if (trimmed) onSave(trimmed)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 overflow-y-auto py-6">
      <div className="bg-card border rounded-lg shadow-lg p-8 w-full max-w-sm space-y-6">
        {TURNSTILE_SITE_KEY && (
          <>
            <TryDemo siteKey={TURNSTILE_SITE_KEY} onSession={onDemo} />
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span className="h-px flex-1 bg-border" />
              or use your own key
              <span className="h-px flex-1 bg-border" />
            </div>
          </>
        )}
        <div className="space-y-4">
          <div>
            <h2 className="text-lg font-semibold">Enter your API key</h2>
            <p className="text-sm text-muted-foreground mt-1">
              Your key is stored in localStorage and sent as{' '}
              <code className="text-xs font-mono bg-muted px-1 rounded">
                Authorization: Bearer …
              </code>
            </p>
          </div>
          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="api-key">API Key</Label>
              <Input
                id="api-key"
                type="password"
                placeholder="lgk_…"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                autoFocus={!TURNSTILE_SITE_KEY}
              />
            </div>
            <Button type="submit" variant={TURNSTILE_SITE_KEY ? 'outline' : 'default'} className="w-full" disabled={!value.trim()}>
              Save &amp; continue
            </Button>
          </form>
        </div>
      </div>
    </div>
  )
}

function TopBar({
  active,
  onNavigate,
  onLogout,
}: {
  active: Page
  onNavigate: (p: Page) => void
  onLogout: () => void
}) {
  return (
    <header className="shrink-0 border-b bg-card">
      <div className="max-w-[1160px] mx-auto px-5">
        <div className="flex items-center justify-between h-[54px]">
          <span className="flex items-center gap-2.5 font-semibold text-[15px]">
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
              <path d="M3 6h5l8 12h5M3 18h5l2.5-3.7M13.5 9.7L16 6h5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            LLM Gateway
          </span>
          <button onClick={onLogout} className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground transition-colors">
            <LogOut size={15} />
            Sign out
          </button>
        </div>
        <nav className="flex gap-1 overflow-x-auto">
          {NAV.map(({ id, label, Icon }) => (
            <button
              key={id}
              onClick={() => onNavigate(id)}
              aria-current={active === id ? 'page' : undefined}
              className={cn(
                'flex items-center gap-2 h-11 px-3 text-[15px] border-b-2 shrink-0 transition-colors',
                active === id
                  ? 'border-foreground text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              <Icon size={15} />
              {label}
            </button>
          ))}
        </nav>
      </div>
    </header>
  )
}

const PAGE_COMPONENTS: Record<Page, React.ComponentType> = {
  playground: PlaygroundPage,
  usage: UsagePage,
  requests: RequestLogPage,
  cost: CostPage,
  keys: ApiKeysPage,
  providers: ProvidersPage,
  settings: SettingsPage,
}

export default function App() {
  const wake = useServerAwake()
  const [apiKey, setApiKey] = useState<string | null>(getStoredApiKey)
  const [demoSession, setDemoSession] = useState<DemoSession | null>(getStoredDemoSession)
  const [activePage, setActivePage] = useState<Page>('playground')

  const handleLogout = useCallback(() => {
    clearStoredApiKey()
    clearStoredDemoSession()
    setApiKey(null)
    setDemoSession(null)
  }, [])

  // Listen for 401 events fired by the API client (revoked or expired key)
  useEffect(() => {
    window.addEventListener('lgk:unauthorized', handleLogout)
    return () => window.removeEventListener('lgk:unauthorized', handleLogout)
  }, [handleLogout])

  function handleSaveKey(key: string) {
    clearStoredDemoSession()
    setDemoSession(null)
    setStoredApiKey(key)
    setApiKey(key)
  }

  function handleDemoSession(key: string, session: DemoSession) {
    setStoredApiKey(key)
    setStoredDemoSession(session)
    setDemoSession(session)
    setApiKey(key)
    setActivePage('playground')
  }

  if (wake.state !== 'awake') {
    return <WakingScreen state={wake.state} elapsedS={wake.elapsedS} onRetry={wake.retry} />
  }

  if (!apiKey) {
    return <ApiKeyModal onSave={handleSaveKey} onDemo={handleDemoSession} />
  }

  const PageComponent = PAGE_COMPONENTS[activePage]

  return (
    <div className="flex flex-col h-screen">
      <TopBar active={activePage} onNavigate={setActivePage} onLogout={handleLogout} />
      {demoSession && <DemoBanner session={demoSession} onExpired={handleLogout} />}
      <main className="flex-1 min-h-0 overflow-auto">
        <PageComponent />
      </main>
    </div>
  )
}
