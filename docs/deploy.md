# Deploying the public demo (free tiers)

The live demo runs entirely on free plans. Nothing here needs a card.

```
browser ──► Vercel (dashboard, static Vite build)
   │
   └──────► Render web service (Docker: NestJS API) ──► Neon Postgres (ledger, tenants, demo caps)
                     │                               └► Render Key Value (Redis: auth cache,
                     │                                  rate-limit windows, response cache, Bull queues)
                     └──► Gemini API (free tier, the demo tenants' model)
            Cloudflare Turnstile (bot check before a demo session)
```

| Piece | Host | Free-plan limits that matter |
| --- | --- | --- |
| API | Render web service, Docker (`render.yaml`) | 512 MB RAM, 0.1 CPU. **Sleeps after 15 minutes without traffic; the first request then takes about a minute.** 750 instance-hours a month per workspace |
| Redis | Render Key Value, free | 25 MB, in memory only. A restart can wipe it; that loses nothing important (see below) |
| Postgres | Neon, free | 1 GB storage; compute scales to zero after 5 idle minutes and resumes in well under a second |
| Dashboard | Vercel, Hobby | Static files |
| Model | Gemini API free tier (Google AI Studio key) | Low per-minute and per-day request limits, shared by every demo visitor. Google may use free-tier prompts, so the demo tells visitors not to enter personal details |
| Bot check | Cloudflare Turnstile | Free |

Why Redis being wiped is fine: money (the ledger, reservations, credits) and
the demo session caps live in Postgres. Redis holds only things that rebuild
themselves: the auth cache, rate-limit windows, cached responses and queued
background jobs (a lost usage-analytics job loses one analytics row; billing is
written inline to Postgres).

## What a demo visitor gets

`POST /api/v1/demo/session` (no auth, only when `DEMO_MODE=true`) takes a
Turnstile token and creates a **new demo tenant** through the same services an
operator uses:

- a tenant flagged `isDemo` (set at creation, immutable);
- a Gemini provider config holding the platform key `DEMO_GEMINI_API_KEY`,
  encrypted with AES-256-GCM like any tenant's key, with `DEMO_RPM` /
  `DEMO_TPM` as its rate limits;
- a prepaid grant of `DEMO_CREDIT_GRANT` credits (a normal grant journal entry);
- an API key that expires after `DEMO_KEY_TTL_MINUTES`.

On the gateway path, a demo key may call only `DEMO_ALLOWED_MODELS` (else 403
`model_not_allowed`), and `max_tokens` is clamped to `DEMO_MAX_TOKENS` (also
when it is absent). Reservation and settlement are the normal billing path, so
the wallet drains and the gateway answers **402 `insufficient_credits`** once
it is empty.

Caps, counted in Postgres (`demo_sessions`, salted IP hashes only):
`DEMO_SESSIONS_PER_IP_PER_DAY` and `DEMO_SESSIONS_PER_DAY`, reset at 00:00 UTC.
Postgres rather than Redis because free Redis can be wiped, which would reset
the caps.

Cleanup: every 15 minutes (and at boot) a job deletes demo tenants older than
`DEMO_RETENTION_HOURS` with all their rows, using the database function
`demo_purge_tenant()`. The billing tables stay append-only for every tenant;
the only exception is that function deleting a whole demo tenant, which the
database allows only for tenants created with `isDemo`. Session rows are
dropped after 48 hours.

### Default limits and why

| Setting | Default | Reasoning |
| --- | --- | --- |
| `DEMO_ALLOWED_MODELS` | `gemini-3.5-flash-lite` | A free-tier Gemini text model (pricing page, checked 2026-12-24). Check it is still on the free tier in AI Studio before launch |
| `DEMO_CREDIT_GRANT` | `10` credits | With the seeded rate card (paid-tier list price $0.30 / $2.50 per 1M tokens, 20% markup, 1 credit = $0.001) the model costs 0.36 credits per 1k input and 3.0 per 1k output tokens. A request reserves about 1.6 credits up front (prompt bound + 512 output tokens) and a short answer (~150 tokens) settles at about 0.5, so 10 credits last roughly 20 short requests and then show the 402 |
| `DEMO_MAX_TOKENS` | 512 | Bounds each request's reservation and Gemini output |
| `DEMO_RPM` / `DEMO_TPM` | 5 / 20,000 | Keeps one visitor well inside Gemini's shared free-tier limits |
| `DEMO_KEY_TTL_MINUTES` | 30 | Long enough to explore, short enough that a leaked key is useless |
| `DEMO_SESSIONS_PER_IP_PER_DAY` / `DEMO_SESSIONS_PER_DAY` | 3 / 100 | At most ~2,000 short requests a day in total. Compare with the model's requests-per-day limit in AI Studio and lower `DEMO_SESSIONS_PER_DAY` if it is smaller |
| `DEMO_RETENTION_HOURS` | 24 | Demo data does not outlive the day |

## Environment variables

### Render web service (`llm-gateway-api`)

`render.yaml` sets the non-secret values; Render asks for the `sync: false`
ones when the Blueprint is created.

| Variable | Value | Secret |
| --- | --- | --- |
| `NODE_ENV` | `production` | |
| `PORT` | set by Render | |
| `DATABASE_URL` | Neon connection string, direct (not pooled), with `sslmode=require` (see Neon below) | yes |
| `REDIS_URL` | from the Key Value instance (`fromService`, internal `redis://` URL) | |
| `ENCRYPTION_KEY` | 64 lowercase hex chars: `openssl rand -hex 32`. Encrypts stored provider keys; changing it strands them | yes |
| `ADMIN_SECRET` | long random string: `openssl rand -hex 32` | yes |
| `CORS_ORIGIN` | the Vercel dashboard URL, e.g. `https://<project>.vercel.app` (comma-separate several) | |
| `TRUST_PROXY_HOPS` | `1` (verify, below) | |
| `MOCK_PROVIDER_ENABLED` | `false` (startup fails if true in production) | |
| `DEMO_MODE` | `true` | |
| `DEMO_SESSIONS_ENABLED` | `true`; the kill switch | |
| `DEMO_PROVIDER` | `gemini` | |
| `DEMO_GEMINI_API_KEY` | Google AI Studio key | yes |
| `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile secret key | yes |
| `DEMO_IP_SALT` | random, ≥ 16 chars: `openssl rand -hex 16` | yes |
| `DEMO_ALLOWED_MODELS` | `gemini-3.5-flash-lite` | |
| `DEMO_RPM`, `DEMO_TPM`, `DEMO_MAX_TOKENS`, `DEMO_CREDIT_GRANT`, `DEMO_KEY_TTL_MINUTES`, `DEMO_SESSIONS_PER_IP_PER_DAY`, `DEMO_SESSIONS_PER_DAY`, `DEMO_RETENTION_HOURS` | defaults above | |
| `NODE_OPTIONS` | optional; the image sets `--max-old-space-size=320` | |

### Vercel project (dashboard)

Root directory `dashboard`, framework preset Vite, build `npm run build`,
output `dist`.

| Variable | Value |
| --- | --- |
| `VITE_API_URL` | the Render service URL, e.g. `https://llm-gateway-api.onrender.com` (no trailing slash) |
| `VITE_TURNSTILE_SITE_KEY` | Cloudflare Turnstile site key (public). Unset hides "Try the live demo" |
| `VITE_ENABLE_VOICE` | leave unset (the Voice tab needs a local voice agent) |

`VITE_*` values are baked in at build time: redeploy after changing them.

### Cloudflare Turnstile

Create a widget (Managed mode) with the Vercel domain as an allowed hostname.
The site key goes to Vercel, the secret key to Render.

## Neon

1. Create a project (Postgres 16 or later) and keep the default database.
2. Copy the **direct** connection string (the host without `-pooler`). Keep
   `sslmode=require`. Prisma's interactive transactions and the advisory lock
   behind the demo caps want a real session, and one small instance does not
   need a pooler. Add `connect_timeout=15` so the first query after Neon's
   scale-to-zero has time to resume, and `connection_limit=5` to keep the
   Prisma pool small:
   `postgresql://USER:PASSWORD@HOST.neon.tech/DBNAME?sslmode=require&connect_timeout=15&connection_limit=5`
   If the copied string has `channel_binding=require`, drop that parameter if
   Prisma refuses to connect.
3. The schema has no `directUrl`: with a direct `DATABASE_URL`, migrations and
   the app use the same string.

Migrations run automatically: the container starts with `prisma migrate
deploy` (applies committed migrations only, never resets) and then the server
(`scripts/start-prod.sh`). A failed migration stops the new container, and
Render keeps the previous one running.

## One-off steps after Neon and Render exist

1. Create the Render Blueprint from `render.yaml` and fill in the secrets. The
   first deploy applies every migration.
2. Seed prices for the demo models once (from a laptop; prints no secrets):

   ```bash
   DATABASE_URL='<neon connection string>' npm run seed:demo-pricing
   ```

   It upserts `model_pricing` for the Gemini free-tier models and creates the
   platform default rate card if none exists. Without it every demo request
   fails with 422 `model_not_priced`. Then restart the Render service once (it
   loads `model_pricing` at boot for the analytics cost column).
3. Set `CORS_ORIGIN` on Render to the Vercel URL once the dashboard is deployed.
4. Smoke test:

   ```bash
   curl https://<render-url>/health          # {"status":"ok"} (may take a minute to wake)
   curl https://<render-url>/health/ready    # db and redis ok
   ```

   Then open the dashboard, pass the bot check and send a message.

### Check the client IP

The per-IP cap uses `req.ip`, which is right only if `TRUST_PROXY_HOPS`
matches the proxies in front of the service. Start one session from a phone on
mobile data and one from a laptop on another network, then:

```sql
SELECT ip_hash, created_at FROM demo_sessions ORDER BY created_at DESC LIMIT 5;
```

Two different hashes: correct. The same hash for both: every visitor shares
one cap; raise `TRUST_PROXY_HOPS` to `2` and check again.

## Kill switch and other levers

- **Stop new sessions:** set `DEMO_SESSIONS_ENABLED=false` on Render and use
  "Save and deploy" (a restart, no rebuild). New sessions get 503
  `demo_disabled`; existing demo keys keep working until they expire (at most
  `DEMO_KEY_TTL_MINUTES`).
- **Turn the demo off entirely:** `DEMO_MODE=false` (the endpoint becomes a
  404). The cleanup job keeps running, so remaining demo tenants are still
  deleted.
- **Cut spend on Gemini:** revoke or rotate the key in AI Studio. Requests
  then fail with a provider error; nothing is billed.
- Limits are environment variables; change them the same way.

## Honest limits

- **Cold start:** after 15 idle minutes Render stops the service. The next
  request waits about a minute while it boots; the dashboard shows a "Waking
  the server" screen and retries `/health` for up to 90 seconds.
- **Gemini free tier:** its per-minute and per-day limits are shared by all
  visitors. When they are hit, the gateway returns the provider's 429 and the
  dashboard says so. Requests per visitor are capped (5 a minute) but many
  visitors at once can still exhaust the shared quota.
- **512 MB RAM:** the image limits the V8 heap to 320 MB. A local run
  of the production build (macOS) idled at about 145 MB RSS; Render's Linux
  container is not measured yet.
- **Cleanup only runs while the service is awake.** A sleeping service
  catches up at boot.
- **Free Redis can be wiped:** in-flight background jobs (analytics rows,
  cache writes) can be lost. Billing and the demo caps are unaffected.
