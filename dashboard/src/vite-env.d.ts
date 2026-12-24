/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Gateway API base URL, e.g. https://llm-gateway-api.onrender.com */
  readonly VITE_API_URL: string
  /** Cloudflare Turnstile site key (public). Unset: no "Try the live demo" button. */
  readonly VITE_TURNSTILE_SITE_KEY?: string
  /** 'true' shows the Voice tab (it talks to a local voice agent on :8000). */
  readonly VITE_ENABLE_VOICE?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
