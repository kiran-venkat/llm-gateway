import { useState, useEffect } from 'react'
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

function ApiKeyModal({ onSave }: { onSave: (key: string) => void }) {
  const [value, setValue] = useState('')

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const trimmed = value.trim()
    if (trimmed) onSave(trimmed)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="bg-card border rounded-lg shadow-lg p-8 w-full max-w-sm space-y-4">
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
              autoFocus
            />
          </div>
          <Button type="submit" className="w-full" disabled={!value.trim()}>
            Save &amp; continue
          </Button>
        </form>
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
  const [apiKey, setApiKey] = useState<string | null>(getStoredApiKey)
  const [activePage, setActivePage] = useState<Page>('playground')

  // Listen for 401 events fired by the axios interceptor
  useEffect(() => {
    const handler = () => setApiKey(null)
    window.addEventListener('lgk:unauthorized', handler)
    return () => window.removeEventListener('lgk:unauthorized', handler)
  }, [])

  function handleSaveKey(key: string) {
    setStoredApiKey(key)
    setApiKey(key)
  }

  function handleLogout() {
    clearStoredApiKey()
    setApiKey(null)
  }

  if (!apiKey) {
    return <ApiKeyModal onSave={handleSaveKey} />
  }

  const PageComponent = PAGE_COMPONENTS[activePage]

  return (
    <div className="flex flex-col h-screen">
      <TopBar active={activePage} onNavigate={setActivePage} onLogout={handleLogout} />
      <main className="flex-1 min-h-0 overflow-auto">
        <PageComponent />
      </main>
    </div>
  )
}
