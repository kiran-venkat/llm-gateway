# Plan: AI usage billing engine

Status: **slice 6b built (local branch `feat/billing-s6b-proof`), awaiting planning review**
Owner: Kiran. Plan/review chat: Claude (planning). Build chats: one per slice.
Last updated: 2026-12-21

> Build chats: read this whole file before you touch code. The section for
> your slice is the contract. If you must deviate, do it, and list the
> deviation in your final summary. Never edit the "Decisions" section;
> propose changes in your summary instead.

---

## 0. Hard constraints

- **No money spent.** No paid LLM API calls (tests and demos use the `mock`
  provider), no new cloud resources, Stripe **test mode only**. The existing
  AWS deployment is not touched by this work.
- Local infra: Homebrew Postgres 16 (`localhost:5432`) and Redis
  (`localhost:6379`). Docker is not installed; `docker-compose.local.yml`
  stays valid but is not required. Integration tests read
  `TEST_DATABASE_URL` and `TEST_REDIS_URL`, so they run against either.
- Work happens on feature branches, never `main`.

---

## 1. What exists today (baseline, read 2026-12-19)

| Area | Today | Reuse? |
| --- | --- | --- |
| Request path | `RequestIdMiddleware → AuthGuard → RateLimitGuard → CacheInterceptor → GatewayController → GatewayService → adapter → StreamService` | Yes. Billing adds one step after `RateLimitGuard` and one after the response. |
| Providers | `IProviderAdapter` + `AdapterRegistry`; adapters are `new()`-ed in `ProvidersModule.onModuleInit` | Yes. Add `MockAdapter` the same way. |
| Cost tracking | `UsageJob` (BullMQ `usage` queue) writes `requests`, `request_spans`, upserts `usage_daily`, then the budget check | Partly. Analytics stays; billing gets its own tables. |
| Pricing | `model_pricing` (USD per 1k tokens, `validFrom`/`validTo`), loaded once at boot into a Map; JS floats | Kept as **provider cost (COGS)** only. Customer prices move to rate cards. |
| Budgets | `tenants.monthlyBudgetUsd`, checked **after** the call in `UsageJob`, which sets a Redis flag that `RateLimitGuard` reads | Replaced in slice 7. |
| Errors | `GlobalExceptionFilter` spreads structured `HttpException` bodies; `402 budget_exceeded` already exists | Yes. |
| Tests | 37 suites, 514 passing, 3 skipped. All unit tests with mocks; no test touches a real DB | Add an integration harness (slice 1). |
| Dashboard | React + Vite + shadcn; `api-client.ts`; pages for usage, cost, request log | Yes. Add pages in slice 10. |

### Defects in today's metering that billing cannot sit on

1. ✅ *Fixed in 2a + 2b.* **Streaming token counts are wrong.** `GatewayService.completeStream`
   records `promptTokens: 0, completionTokens: chunkCount`. None of the
   three adapters asks the provider for stream usage.
2. ✅ *Fixed in 2a + 2b.* **Failed calls are not metered.** The non-streamed error path enqueues
   nothing. A stream that fails midway is recorded as `status: 'success'`.
3. ✅ *Fixed in 3 (server `usageEventId` keys `requests` and `usage_events`).* **Metering bypass via `X-Request-Id`.** `requests.id` is the client's
   `X-Request-Id`. A non-UUID or reused value makes `createRequest` throw
   on every retry, so the usage is lost and the call is free.
4. **`UsageJob` is not idempotent.** If `createRequest` succeeds and a later
   step fails, every retry dies on the PK conflict, and `usage_daily` is
   permanently short.
5. **Floats for money**, and pricing ignores effective dates.
6. **Budgets are async.** Concurrent requests all pass the guard before the
   flag is set. The scope doc already admits overspend.
7. ✅ *Fixed in 2a + 2b (real adapters forward `signal`).* **Client disconnect does not abort the provider call.** Tokens keep
   being generated and billed by the provider.

---

## 2. Decisions

| # | Decision | Why |
| --- | --- | --- |
| D1 | **Unit of account: credits, stored as `BIGINT` micro-credits (µcr, 1 credit = 1,000,000 µcr).** No floats, no `DECIMAL` arithmetic in JS. APIs return credits as decimal strings (`"12.345678"`). | Integer maths is exact and fast; 1 µcr is far below any real price. |
| D2 | **Credit conversion is a rate-card property.** Each rate-card item is a price in µcr per 1k tokens, so "1 credit = N tokens" is shown per model and direction (`N = 1e9 / ucr_per_1k`). The default card is seeded from `model_pricing`: `ucr_per_1k = round(usd_per_1k / USD_PER_CREDIT × 1e6)`, plus the card's markup. `USD_PER_CREDIT` (default 0.001) is the only global conversion (top-ups, invoices). *Revised 2026-12-19 (planning review of slice 3): the global `TOKENS_PER_CREDIT` is dropped; one N across models that differ 30x in cost is meaningless.* | Lets you say "1 credit = N tokens" per model without hard-coding it in the ledger. |
| D3 | **Ledger of record = Postgres.** Wallet spend uses a single `UPDATE … SET balance = balance - x` guarded by a `CHECK (balance >= min_balance)` constraint, in the same transaction as the journal postings. Redis is not used for money. See §4.3. | Overspend becomes a database invariant, not an application promise. |
| D4 | **Reserve before, settle after, release on failure.** Synchronous reserve on the hot path. This deliberately breaks ADR-002 ("never block the hot path with DB writes") for this one step; recorded as ADR-006 in slice 6. | "Overspend impossible" cannot be async. |
| D5 | **If `max_tokens` is absent, the gateway injects a default** (`billing_accounts.default_max_tokens`, default 4096, capped by the model's limit) and passes it to the provider. Reservation = upper bound of prompt tokens + `max_tokens`, priced at the current tier. (User decision, 2026-12-19.) | Makes the reservation a true upper bound. Trade-off: long answers can stop at the cap with `finish_reason=length`. |
| D6 | **Prompt-token upper bound = UTF-8 byte length + 8 per message.** Not chars/4. | Byte-level tokenizers never emit more tokens than bytes. Over-reserves ~4x on English, which is released at settle. A real tokenizer would tighten it (out of scope). |
| D7 | **One wallet per tenant.** Per-API-key controls are **budgets** (limits), not wallets. | Per-key wallets multiply hot rows and confuse customers. |
| D8 | **Billing mode per tenant: `prepaid` or `postpaid`.** Same code path: postpaid is a wallet whose `min_balance = -credit_limit`. Invoices bring the balance back up. | One reservation path to prove correct, not two. |
| D9 | **Graduated tiers only, with non-increasing prices**, measured on period-to-date tokens per (tenant, model, direction). Volume ("all units at the new tier") pricing is rejected. | Volume tiers retroactively reprice earlier calls, which a prepaid per-call ledger cannot do honestly. Non-increasing prices make "current tier price" a safe upper bound for reservations. |
| D10 | **Every gateway request gets a server-generated `usage_event_id`** (UUID v4) as the idempotency key. The client's `X-Request-Id` is stored as `client_request_id` and trusted for nothing. | Fixes defect 3. |
| D11 | **Settlement runs inline right after `res.end()`** (client already has its bytes), in one DB transaction: insert usage event (`ON CONFLICT DO NOTHING`) + rate + journal + resolve reservation. On failure it enqueues a BullMQ retry carrying the same event id. A sweeper is the last resort. | The durable record is Postgres, not a Redis queue. BullMQ is only the retry path. |
| D12 | **Failure policy: charge tokens delivered.** Provider error before first token → release, charge 0. Provider error midway **and** client disconnect → charge prompt + completion tokens delivered (provider-reported usage if it arrived, else the estimate; flagged `usage_source=estimated`). `billing_accounts.charge_partial_on_provider_error` exists but **defaults to `true`**. Client disconnect aborts the provider call. Cache hit → metered, charged 0. Gateway-internal retries of the provider call → one event. (User decision, 2026-12-19.) | The customer received value and we paid the provider; fair, explainable, and a disconnect-before-the-end trick doesn't make calls free. |
| D13 | **All ledger accounts are per tenant**, including revenue and write-off. Platform totals = `SUM` across tenants. | A single global `revenue` row would serialize every settle across all tenants. |
| D14 | **Postings are append-only.** UPDATE/DELETE on `ledger_postings` and `journal_entries` is blocked by trigger. Corrections are new reversing or adjusting entries. | Auditability; reconciliation can trust history. |
| D15 | **Stripe gets hourly aggregates per tenant, not per-call meter events**, each with a deterministic `identifier` for idempotency. | Stays well under Stripe rate limits; idempotency is one key per window. |
| D16 | **Integration tests use a real Postgres DB `llmgateway_test`** and Redis DB index 15 via `TEST_DATABASE_URL` / `TEST_REDIS_URL`. The harness refuses to run if the DB name does not end in `_test` or the Redis index is 0. (User decision, 2026-12-19.) | Concurrency claims need a real database. |

---

## 3. Architecture and data model

### 3.1 Flow (after slice 6)

```
client
  │
  ▼
RequestId → Auth → RateLimit → CacheInterceptor (hit → cache_hit event, no reservation)
                                   ▼
                        GatewayService: route → price (422 model_not_priced) →
                                   │  1 txn: lock wallet accounts, budget rows;
                                   │  reserve R µcr (402 insufficient_credits / budget_exceeded);
                                   │  insert reservation(held)
                                   ▼
                        adapter (AbortSignal)
                                   │
                         res.end() │  (client is done)
                                   ▼
                        UsageRecorder.settle(event)   ── on error ─► BullMQ 'billing-settle' retry (same event id)
                                   │  1 txn: INSERT usage_event ON CONFLICT DO NOTHING
                                   │         rate → usage_charge
                                   │         journal: reserved → revenue + available (refund of unused)
                                   │         budget counters: reserved → spent
                                   │         reservation → settled
                                   ▼
                        UsageJob (existing analytics: requests, usage_daily) — unchanged role
Sweeper (every minute): held reservations past expires_at → released + recon finding
Recon job (hourly + on demand): events ↔ ledger ↔ Stripe → drift report
Stripe sync (hourly): closed windows → meter events; webhook inbox → invoice postings
```

New module: `src/modules/billing/` with sub-folders `metering/`, `rating/`,
`ledger/`, `wallet/`, `budgets/`, `stripe/`, `reconciliation/`. Each follows
the repo's module pattern (service / repository / controller). Raw SQL via
`Prisma.sql` where row locks, `ON CONFLICT` or `CHECK` behaviour matters.

### 3.2 Tables

All money columns are `BIGINT` µcr unless noted. All tables carry `tenant_id`
(the repo rule), except the ones marked global.

**Metering**

- `usage_events`: immutable facts, one per gateway request.
  - `id uuid PK` (server-generated, the idempotency key), `tenant_id`,
    `api_key_id`, `client_request_id varchar(128) null`
  - `provider`, `model`, `requested_model`, `stream bool`, `cache_hit bool`
  - `outcome`: `success | provider_error_before_output | provider_error_midstream | client_disconnected | cache_hit`
  - `prompt_tokens int`, `completion_tokens int`, `usage_source`: `provider | estimated | none`
  - `occurred_at` (call start, gateway clock), `completed_at`, `received_at default now()` (DB clock)
  - `payload_hash char(64)` (SHA-256 of the canonical payload; detects "same id, different body")
  - `provider_cost_usd_micros bigint` (COGS from `model_pricing`, for margin)
  - indexes: `(tenant_id, occurred_at)`, `(api_key_id, occurred_at)`
- `usage_ingest_conflicts`: same id arrived with a different `payload_hash` (kept for recon; first write wins).

**Rating**

- `rate_cards`: `id`, `tenant_id null` (null = platform default; global), `name`
- `rate_card_versions`: `id`, `rate_card_id`, `version int`, `effective_from timestamptz`, `markup_bps int`, `created_at`. Unique `(rate_card_id, effective_from)`. **Immutable once `effective_from <= now()`** (trigger). New prices only by scheduling a new version.
- `rate_card_items`: `version_id`, `provider`, `model`, `direction (input|output)`, `tier_start_tokens bigint`, `ucr_per_1k_tokens bigint`. Unique `(version_id, provider, model, direction, tier_start_tokens)`. Validation: first tier starts at 0; prices non-increasing as tiers go up.
- `usage_period_totals`: `(tenant_id, period_start, provider, model)` PK, `input_tokens bigint`, `output_tokens bigint`. Running totals that drive graduated tiers; updated inside settle.
- `usage_charges`: `usage_event_id PK/FK`, `rate_card_version_id`, `input_ucr`, `output_ucr`, `markup_ucr`, `total_ucr`, `billable bool`, `journal_entry_id`.

**Ledger** (double-entry)

- `ledger_accounts`: `id`, `tenant_id`, `code` (`customer_available | customer_reserved | revenue_usage | grants | accounts_receivable | stripe_cash | write_off | refunds`), `normal_side (debit|credit)`, `balance bigint` (cached, in normal-side orientation), `min_balance bigint null`, `version bigint`. Unique `(tenant_id, code)`. **`CHECK (min_balance IS NULL OR balance >= min_balance)`**.
- `journal_entries`: `id`, `tenant_id`, `kind (grant|reserve|settle|release|refund|invoice|payment|adjustment|write_off)`, `idempotency_key unique`, `reference_type`, `reference_id`, `effective_at`, `posted_at default now()`, `memo`, `reverses_entry_id null`.
- `ledger_postings`: `id`, `entry_id`, `account_id`, `amount bigint` (signed: + debit, − credit).
  **Constraint trigger (DEFERRABLE INITIALLY DEFERRED): `SUM(amount) = 0` per entry.** UPDATE/DELETE blocked.
- `reservations`: `id`, `tenant_id`, `api_key_id`, `usage_event_id unique`, `amount_ucr`, `rate_card_version_id`, `prompt_token_bound`, `max_output_tokens`, `status (held|settled|released|expired)`, `expires_at`, `created_at`, `resolved_at`.

Journal shapes (Dr = debit, Cr = credit; all accounts are the tenant's):

| Event | Postings |
| --- | --- |
| Grant / top-up N | Dr `grants` N · Cr `customer_available` N |
| Reserve R | Dr `customer_available` R · Cr `customer_reserved` R |
| Settle A ≤ R | Dr `customer_reserved` R · Cr `revenue_usage` A · Cr `customer_available` R−A |
| Settle A > R (overrun) | Dr `customer_reserved` R · Dr `customer_available` min(A−R, headroom) · Dr `write_off` rest · Cr `revenue_usage` A |
| Release R | Dr `customer_reserved` R · Cr `customer_available` R |
| Refund X of a settled call | Dr `refunds` X · Cr `customer_available` X (`reverses_entry_id` set) |
| Invoice X (postpaid) | Dr `accounts_receivable` X · Cr `customer_available` X |
| Payment X (Stripe webhook) | Dr `stripe_cash` X · Cr `accounts_receivable` X |

**Budgets**

- `budgets`: `id`, `tenant_id`, `scope (tenant|api_key)`, `api_key_id null`, `period (monthly)`, `limit_ucr`, `soft_threshold_bps default 8000`, `active`.
- `budget_periods`: `(budget_id, period_start)` PK, `limit_ucr` (copied), `reserved_ucr`, `spent_ucr`, **`CHECK (reserved_ucr + spent_ucr <= limit_ucr)`**.
- `budget_alerts`: PK `(budget_id, period_start, threshold_bps)`, so each alert fires exactly once.

**Billing accounts and Stripe**

- `billing_accounts`: `tenant_id PK`, `mode (prepaid|postpaid)`, `default_max_tokens`, `credit_limit_ucr`, `stripe_customer_id`, `stripe_subscription_id`, `charge_partial_on_provider_error bool`.
- `stripe_meter_pushes`: `id`, `tenant_id`, `window_start`, `window_end`, `quantity`, `identifier unique`, `status (pending|sent|failed)`, `attempts`, `last_error`, `sent_at`.
- `stripe_webhook_inbox`: `stripe_event_id PK`, `type`, `payload jsonb`, `received_at`, `processed_at`, `error`. Global.
- `invoices`: `id`, `tenant_id`, `stripe_invoice_id unique`, `period_start`, `period_end`, `amount_ucr`, `status`, `journal_entry_id`.

**Reconciliation**

- `recon_runs`: `id`, `started_at`, `finished_at`, `scope`, `checks`, `findings_count`, `status`.
- `recon_findings`: `id`, `run_id`, `check_code`, `tenant_id`, `entity_type`, `entity_id`, `expected`, `actual`, `delta_ucr`, `status (open|resolved|ignored)`, `resolution_entry_id`, `fingerprint` (unique among open findings, so reruns don't duplicate).

### 3.3 Invariants (each is a test, and each is a recon check)

- I1 Every journal entry sums to 0.
- I2 For every account, `balance` = signed sum of its postings.
- I3 `customer_available.balance >= min_balance` at every commit (DB-enforced).
- I4 Every usage event has exactly one charge row, and each **billable** charge has exactly one settle journal (non-billable reasons incl. `zero_amount`, `partial_waived` have none). *(Amended in slice 6.)*
- I5 Every reservation ends `settled`, `released` or `expired`, never `held` past `expires_at` + sweeper interval.
- I6 Per tenant: `revenue_usage` = Σ `usage_charges.total_ucr` where billable.
- I7 `budget_periods.reserved_ucr` = Σ held reservations in scope; `spent_ucr` = Σ settled charges in scope.
- I8 (postpaid) Σ pushed meter quantity per tenant per period = Σ billable charges in that period (allowing for late events in the next window).
- I9 Replaying any set of usage events any number of times, in any order, leaves every balance unchanged after the first application.

---

## 4. The hard problems

### 4.1 A stream that fails halfway

- Adapters attach real usage to the final `StreamChunk` (`usage?: {promptTokens, completionTokens}`): OpenAI via `stream_options.include_usage`, Anthropic from `message_start` + `message_delta`, Gemini from `usageMetadata`.
- `StreamService` tracks content and the last usage it saw, and **always** returns an outcome, even when it catches an error.
- If no provider usage arrived (the stream died or the client left): `usage_source = estimated`; prompt = the reserved bound's real-text estimate (bytes/4), completion = bytes/4 of content actually generated. Flagged on the event, so it shows up in reports.
- `req.on('close')` → `AbortController.abort()` → adapters pass `signal` to the SDK, which stops provider generation (fixes defect 7).
- Policy D12 decides what is billed. Tokens are always recorded.

### 4.2 Retries and duplicates

- Three layers, three answers:
  1. **Gateway retries the provider** (`callWithRetry`): still one gateway request → one event. Tokens from the attempt that produced output.
  2. **Our own retries** (inline settle fails → BullMQ retry, job redelivery, sweeper racing settle): same `usage_event_id` → `INSERT … ON CONFLICT DO NOTHING`. Rating, journal and reservation update are in the **same transaction**, so "event exists" ⇔ "event settled". A different payload under the same id → `usage_ingest_conflicts`, first write wins.
  3. **Client retries**: a new gateway request is a new event and is billed again (correct: two calls happened). A client `Idempotency-Key` header is out of scope.
- `journal_entries.idempotency_key` (`settle:{event_id}`, `reserve:{event_id}`, `grant:{admin_request_id}`) is a second guard against double-posting from any code path.

### 4.3 Concurrent spend from one wallet: Postgres row lock vs Redis Lua

| | Postgres conditional UPDATE + CHECK | Redis Lua (check-and-decrement) |
| --- | --- | --- |
| Atomicity | Row lock on the wallet row; CHECK enforced at commit | Lua script runs atomically |
| Durability | WAL, synchronous commit | AOF `everysec` can lose ~1s of writes; a failover can lose more |
| Same transaction as ledger postings | Yes, by construction | No. Needs a second write to Postgres, so drift exists by design and must be reconciled forever |
| Throughput on one hot wallet | Serialized per wallet. **Measured (6b, ADR-006): 243–366 reserve + settle pairs/s**, reserve p50 1.35 ms uncontended (the 1–5k/s guess was ~10× high) | **Measured: 4.7k–40k/s**, p50 0.11–1.19 ms |
| Failure mode | Lock contention → latency | Silent money loss or double-spend after a Redis failover |

**Pick Postgres.** Throughput of one tenant's wallet is bounded by that
tenant's LLM call rate, which is far below Postgres row-lock throughput: a
provider call takes hundreds of milliseconds, and the lock is held for a
few. Correctness and a single source of truth are worth more. If a single
wallet ever becomes hot, the next step is **escrow sharding**: move blocks of
credit from the wallet into N sub-wallets (still Postgres), not Redis.

Deadlock avoidance: one transaction locks rows in a fixed order: wallet
account → tenant budget period → key budget period → `usage_period_totals`.

### 4.4 Price changes mid-period

- Versions are effective-dated and **immutable once effective**; you can only schedule future versions.
- A call is priced by the version effective at its `occurred_at` (call start). Reserve and settle use the same version id, stored on the reservation. A call that straddles a price change pays the start price.
- Graduated tiers use period-to-date totals updated under lock inside settle. The sum of incremental charges equals the price of the period total, **regardless of settle order**, because each increment is priced at the tier boundaries crossed. Property-tested.
- Re-rating history is out of scope. Corrections are adjustment journals.

### 4.5 Clock skew and late events

- `occurred_at` comes from the gateway clock, `received_at` from the DB clock. Events with `occurred_at > received_at + 5 min` are clamped to `received_at` and flagged.
- Period assignment uses `occurred_at`. A late event lands in its true period for tiers and reporting.
- Postpaid: a window is pushed to Stripe only once it is closed + a 1h grace period **and** has no `held` reservations with `occurred_at` in it. Events later than that go into the next window as an adjustment line (the meter identifier says so). Stripe rejects meter timestamps older than its limit (verify the exact limit in slice 8), so very late events become invoice items.
- Single gateway instance today; with several, NTP skew is seconds and affects only which side of a price boundary a call falls on. Documented, not engineered.

### 4.6 Refunds of failed calls

- Automatic: D12. Pre-output failures are released (never charged). Midway failures and disconnects are charged for tokens delivered (D12 as corrected); a tenant with `charge_partial_on_provider_error = false` gets them at 0.
- Manual: `POST /api/v1/admin/billing/refunds {usage_event_id, amount, reason}` posts a reversing entry against the original settle, capped at the original charge (sum of refunds ≤ charge, checked under lock). Never edits the original.

### 4.7 Problems you didn't list that will bite

- **Reservation leak.** The process dies between reserve and settle. The sweeper expires `held` reservations after `expires_at` (request timeout + margin) and releases them. If the event shows up later, settle charges from `available` directly (possibly overrun → write-off) and recon flags it.
- **Overrun.** The provider reports more tokens than the bound (e.g. hidden reasoning tokens). Charge what we can within headroom, write off the rest, and count overruns as a metric. The mock provider has an `overrun` scenario.
- **Cache path.** `CacheInterceptor` returns before the handler. It must still produce a `cache_hit` event and release the reservation.

---

## 5. Slices (build order)

Status legend: ⬜ not started · 🟨 in progress · ✅ done · 🔁 needs fix-up

| # | Slice | Status |
| --- | --- | --- |
| 1 | Mock provider + integration test harness | ✅ 2026-12-19, branch `feat/billing-s1-mock-harness` (local, not pushed). Reviewed: tsc, `test:int` 30/30 re-run by planning chat. Design per build prompt; see change log |
| 2a | Token capture, gateway side (mock only): stream outcomes, deferred headers, abort on disconnect, failure metering, idempotent `UsageJob`, `test:int` in CI | ✅ reviewed (planning chat re-ran unit 599 + int 39/39); 2026-12-19, branch `feat/billing-s2a-token-capture` (local, not pushed; based on `feat/billing-s1-mock-harness`). CI job unverified until pushed. See change log |
| 2b | Token capture, real adapters: OpenAI/Anthropic/Gemini stream usage + `signal` forwarding (SDKs mocked) | ✅ reviewed (planning chat re-ran tsc, unit 635 + int 39/39); 2026-12-19, branch `feat/billing-s2b-adapter-usage` (local, not pushed; based on `feat/billing-s2a-token-capture`). Real adapters verified with mocked SDKs only (no paid calls). See change log |
| 3 | Usage events: idempotent metering on every path | ✅ 2026-12-19, branch `feat/billing-s3-usage-events` (local, not pushed; based on `feat/billing-s2b-adapter-usage`). Reviewed: planning chat re-ran tsc, unit 700 + int 59/59, read the migration and recorder. Unit 700 + int 59/59 (×2). See change log |
| 4 | Rate cards and rating | ✅ 2026-12-20, branch `feat/billing-s4-rating` (local, not pushed; based on `feat/billing-s3-usage-events`). Unit 768 + int 72/72 (×2). Reviewed (planning chat re-ran tsc, unit 768 + int 72/72, read triggers + rating). Fix-up done 2026-12-20 (a new version must re-list every model of the latest version or name it in `remove_models`; append-only timeline): unit 783 + int 76/76 (×2); fix-up reviewed by planning chat. Deviations in change log (base line derived from the rounded total, same-transaction exception in the immutability trigger) |
| 5 | Double-entry ledger + prepaid wallet (no hot-path wiring) | ✅ 2026-12-20, branch `feat/billing-s5-ledger-wallet` (local, not pushed; based on `feat/billing-s4-rating` incl. its fix-up). Unit 849 + int 104/104 (×2); reviewed (planning chat re-ran tsc, unit 849 + int 104/104, read the triggers). 500 parallel reserves vs 100 credits: 100 ok / 400 `insufficient_credits` / 0 deadlocks, ×3. Deviations in change log (trigger lock is `FOR NO KEY UPDATE`, extra `ledger_accounts` guard) |
| 6a | Reserve / settle / release on the hot path: all logic (reserve, settle incl. overrun and direct settle, release, sweeper, fail-closed, `max_tokens` injection, 402) + functional tests | ✅ 2026-12-20, branch `feat/billing-s6a-reserve-settle` (local, not pushed; based on `feat/billing-s5-ledger-wallet`, not yet merged into main). Unit 871 + int 124/124 (×2). Deviations in change log (`zero_amount` reason, adapter lookup before reserve, mock seed `default_max_tokens` 50, reservation guard trigger); reviewed (planning chat re-ran tsc, unit 871 + int 124/124, checked settle lock order and the cache-key/max_tokens interaction) |
| 6b | Proof and measurement: 1,000 × 20 concurrency run, replay (I9), kill-switch scenarios, invariant SQL checks, `bench-reserve.ts`, ADR-006, §6 numbers | ✅ 2026-12-21, branch `feat/billing-s6b-proof` (local, not pushed; based on `feat/billing-s6a-reserve-settle`). Unit 888 (59 suites, 3 skipped) + int 136/136 (×2) + `test:concurrency` 45/45 (×2). No money-path bug found. Deviations in change log (expected provider 503s, phased service run, D3 job removal, one unexplained D4 stall on the first run); reviewed: planning chat re-ran `test:concurrency` 45/45 (7 min; 8,676 ok / 9,526 402 / 965 422 / 0 unexpected 5xx; replay identical; crash: 29/29 held → expired + released) |
| 6c | Shorten the wallet lock hold (reserve + settle), measured before/after with `bench:reserve`; root-cause the two 6b flakes | ⬜ |
| 7 | Budgets and limits per tenant and per key | ⬜ |
| 8 | Postpaid: Stripe meters, invoices, webhook inbox | ⬜ |
| 9 | Reconciliation + drift report + fix | ⬜ |
| 10 | Dashboard pages | ⬜ |

Every slice must leave `npm run lint:ci`, `npx tsc --noEmit`, `npm test`,
`npm run test:int` (from slice 1 on) and `npm run build` green.

---

### Slice 1: Mock provider + integration test harness

**Goal:** run the full gateway end to end with no paid provider, and have a
real-Postgres test harness that every later slice builds on.

**Touches:** `src/modules/providers/adapters/mock/` (new),
`providers.module.ts`, `router/model-map.constant.ts`,
`config/config.schema.ts` + `config.service.ts`,
`common/dto/stream-chunk.dto.ts` (additive), `provider-status.service.ts`
(mock must not probe the network), `scripts/seed-mock.ts` (new),
`test/` (new integration config + helpers), `package.json` scripts,
`.env.example`.

**Migrations:** none.

**Design:**
- `MockAdapter` (`name = 'mock'`), registered only when `MOCK_PROVIDER_ENABLED=true`. Joi: boolean, default `false`, and **startup fails if true while `NODE_ENV=production`**.
- Routing: `mock-` prefix → `mock` in `MODEL_PREFIX_MAP` (so `RateLimitGuard`'s inference works too).
- Deterministic tokens: prompt = `ceil(utf8Bytes(all message contents) / 4) + 4 × messages`; completion = `min(max_tokens ?? 64, 64)` words `"tok"`, one word per stream chunk.
- Scenarios by model name:
  - `mock-default`: normal.
  - `mock-fail-before`: throws a `GatewayError` (`provider_unavailable`, `retryable: false`, 503) before any output, in both `complete` and `completeStream`.
  - `mock-fail-midstream`: streams 5 chunks, then throws; `complete` throws after a delay.
  - `mock-slow`: `MOCK_CHUNK_DELAY_MS` (default 25) between chunks.
  - `mock-overrun`: reports `completionTokens = (max_tokens ?? 64) + 10`.
  - `mock-no-usage`: stream ends without usage on the final chunk.
- `StreamChunk` gets optional `usage?: { promptTokens: number; completionTokens: number }`. Mock fills it on the final `done` chunk (except `mock-no-usage`). Nothing consumes it yet.
- `scripts/seed-mock.ts`: idempotent; creates tenant `mock-tenant`, an API key (prints the raw key once), and a `mock` provider config with a dummy encrypted key. Needs no real provider keys.
- Integration harness:
  - `test/jest-integration.json`, files `*.int-spec.ts`, `runInBand`, so `npm test` does not pick them up.
  - `globalSetup`: refuse unless the `TEST_DATABASE_URL` DB name ends in `_test` and the `TEST_REDIS_URL` DB index is not 0; then `prisma migrate reset --force --skip-seed` against it.
  - Helpers: `createTestApp()` (real `AppModule`, same pipes/filters/middleware as `main.ts`), `seedTenantWithMockProvider()`, `waitFor(predicate, timeoutMs)`, `truncateAll()` between files, and an SSE parse helper.
  - `npm run test:int`.

**Acceptance criteria:**
1. `POST /v1/chat/completions {model:"mock-default"}` returns 200 with OpenAI-shaped body and deterministic `usage`.
2. Streaming `mock-default` returns SSE chunks then `data: [DONE]`.
3. `mock-fail-before` returns 503 with the structured error body and `request_id`.
4. `mock-fail-midstream` streaming emits 5 content chunks, then `{error:true}`, then `[DONE]`.
5. After a successful call, a `requests` row appears (async `UsageJob` really ran against the test DB).
6. With `MOCK_PROVIDER_ENABLED` unset, `mock-default` does not route to the mock (404 provider not registered, or no config).
7. `NODE_ENV=production` + `MOCK_PROVIDER_ENABLED=true` fails config validation.
8. Existing 514 unit tests still pass.

**Tests:** unit for `MockAdapter` (every scenario, token math, `estimateTokens`, `mapError`), config schema cases, the prefix map; integration for criteria 1–6.

**Verify manually:** `createdb llmgateway_test`; run the seed against the dev DB; start the app with `MOCK_PROVIDER_ENABLED=true`; `curl` a normal and a `-N` streaming request with the printed key.

---

### Slice 2: Accurate token capture

**Goal:** every call, including failed and abandoned streams, yields correct
or explicitly estimated token counts. This fixes defects 1, 2 and 7 for analytics before billing exists.

**Touches:** three real adapters + mock, `IProviderAdapter.completeStream(request, apiKey, signal?)`, `StreamService` (returns `StreamOutcome {outcome, usage, usageSource, content, firstChunkMs, totalMs}`, listens for client `close`, **defers `flushHeaders()` until the first chunk** so a failure before any output returns a real HTTP error instead of 200 + SSE error), `GatewayService` (both paths enqueue usage on error too, with the right `status`), `UsageJob` (made idempotent: `createRequest` → upsert-or-skip on id; `usage_daily` increment only when the request row was newly inserted, in one transaction).

**Migrations:** none (maybe `requests.status` values documented: `success | error | error_midstream | client_disconnected | cached`).

**Acceptance:** streamed `mock-default` records exact prompt/completion tokens; `mock-fail-midstream` records `error_midstream` with estimated completion tokens; `mock-fail-before` (non-stream and stream) records an `error` row; a client disconnect aborts the adapter (mock observes `signal.aborted`) and records `client_disconnected`; re-processing the same `UsageJob` twice leaves `usage_daily` unchanged. Real adapters: unit tests with mocked SDK streams prove usage extraction (OpenAI `include_usage`, Anthropic `message_start`/`message_delta`, Gemini `usageMetadata`) and that `signal` is forwarded. **No real API calls.**

**Tests:** unit per adapter; `StreamService` outcome matrix; integration for each mock scenario + disconnect (supertest request aborted mid-stream) + duplicate job replay.

**Also in slice 2:** mock `slow=MS` honours `signal` (stops yielding once aborted); a CI job running `npm run test:int` with Postgres 16 + Redis service containers (free on public repos).

**Verify:** `curl -N` with `[[mock:slow=200]]` and Ctrl-C midway; the `requests` row shows `client_disconnected` and fewer tokens; `[[mock:fail_before]]` streamed returns HTTP 503.

---

### Slice 3: Usage events and idempotent metering

**Goal:** an append-only, idempotent `usage_events` table written for every gateway request on every path, keyed by a server-generated id (fixes defect 3).

**Touches:** new `billing/metering/` (`UsageRecorder`, repository); `RequestIdMiddleware` untouched, but `GatewayService`/`CacheInterceptor` now generate `usageEventId` (`req.usageEventId`, set early, e.g. in a tiny middleware or `AuthGuard` successor) and pass `client_request_id` separately; `requests.id` switches to the server id (client id stored in a new `requests.clientRequestId`).

**Migrations:** `usage_events`, `usage_ingest_conflicts`; `requests.clientRequestId`.

**Design:** `UsageRecorder.record(event)`: inline after `res.end()`, `INSERT … ON CONFLICT (id) DO NOTHING RETURNING id`; on conflict compare `payload_hash`, log a conflict row if different. On DB error enqueue `billing-settle` BullMQ job with the same payload (attempts 10, exponential). The existing `UsageJob` keeps doing analytics.

**Acceptance:** one event per request for all five outcomes; `X-Request-Id: not-a-uuid` and a reused `X-Request-Id` are both metered correctly (regression for defect 3); replaying the same event 3× → one row; same id + different payload → one row + one conflict; DB down during inline record → event lands via retry once DB is back (integration: simulate by making the repository throw once).

**Tests:** unit for canonical payload hashing; integration for the above, plus a 200-concurrent-request run asserting `count(usage_events) = 200`.

**Verify:** fire mixed scenarios with a script; `SELECT outcome, count(*) FROM usage_events GROUP BY 1`.

---

### Slice 4: Rate cards and rating

**Goal:** turn a usage event into an exact µcr charge using the effective-dated, tenant-aware, tiered, marked-up rate card. Charges recorded; no wallet yet.

**Touches:** `billing/rating/` (`RatingService` pure functions + `RateCardService`/repository + admin controller under `AdminGuard`), seed of the default card from `model_pricing` + `TOKENS_PER_CREDIT`.

**Migrations:** `rate_cards`, `rate_card_versions` (+ immutability trigger), `rate_card_items`, `usage_period_totals`, `usage_charges`.

**Design:** `rate(eventTokens, versionItems, periodTotalsBefore, markupBps) → {input_ucr, output_ucr, markup_ucr, total_ucr}`, integer maths only (`BigInt`). **Rounding is telescoped:** an event's charge = `ceilCum(after) − ceilCum(before)`, where `ceilCum(T)` is the exact cumulative price of the first T period tokens, rounded up to whole µcr. Rounding each event on its own would leave the sum up to 1 µcr per event away from the price of the total. Tenant card falls back to the default card per model. Unknown model → event recorded, charge `billable=false`, recon finding later. Rating runs in the same transaction as the event insert (extends slice 3's transaction).

**Admin API:** `POST /api/v1/admin/rate-cards/:id/versions` (future `effective_from` only), `GET …/versions`, `GET /api/v1/billing/rate-card` (tenant's effective card).

**Acceptance:** golden tests for tier-boundary crossing; **property test: for random token sequences, Σ incremental charges = rate(total) exactly, regardless of order (within one version)**; a version scheduled at T prices calls that start at T−1ms old and at T new; editing an effective version is rejected by the DB; tier prices that increase are rejected.

**Tests:** unit (pure rating, property test with a seeded PRNG, no new dependency needed), integration (version switch, tenant override, unknown model).

---

### Slice 5: Double-entry ledger + prepaid wallet

**Goal:** a correct ledger and wallet, proven under concurrency, before it touches the hot path.

**Touches:** `billing/ledger/` (`LedgerService.post(entry, postings)`, the **only** writer; sorts account updates by id; idempotency key), `billing/wallet/` (`WalletService.grant`, `balance`, `history`), admin grant endpoint, tenant wallet + ledger read endpoints.

**Migrations:** `ledger_accounts` (+ CHECK), `journal_entries`, `ledger_postings` (+ deferred balance trigger, append-only trigger), `billing_accounts`. Backfill: every existing tenant gets accounts + a prepaid `billing_accounts` row with 0 balance.

**Acceptance:** an unbalanced entry is rejected by the DB even when bypassing `LedgerService` (raw SQL test); UPDATE/DELETE of postings rejected; grant is idempotent on key; **concurrency: 500 parallel 1-credit debits against a 100-credit wallet → exactly 100 succeed, final balance 0, I1–I2 hold**; balance API returns decimal strings.

**API:** `POST /api/v1/admin/tenants/:id/credits {amount, idempotency_key, memo}`, `GET /api/v1/billing/wallet`, `GET /api/v1/billing/ledger?cursor=` (tenant-scoped, keyset-paginated).

---

### Slice 6: Reserve / settle / release on the hot path

**Goal:** wire the wallet into every request. Overspend is impossible.

**Touches:** `BillingGuard` (after `RateLimitGuard`), `ReservationService`, `max_tokens` injection (D5) in the DTO → `GatewayRequest` path, `UsageRecorder` settle transaction (event + charge + journal + reservation), release on pre-output failure and on cache hit, sweeper (`@Cron` every minute via BullMQ, same pattern as `DailyCloseJob`), response headers `X-Credits-Remaining`, `X-Credits-Charged` (non-stream only). ADR-006 in `docs/decisions/`.

**Migrations:** `reservations`.

**Errors:** `402 {error:"insufficient_credits", message, required_credits, available_credits, request_id}`.

**Acceptance (the headline test):** wallet funded with F, **1,000 concurrent streamed and non-streamed mock requests across scenarios**, repeated 20 runs: no 5xx; every rejection is a clean 402; I1–I7 hold; `available >= 0` at every sampled point; final `available = F − Σ charges`; zero `held` reservations after the sweeper. Also: kill-switch test where settle throws (reservation stays held → sweeper releases → recon will flag); overrun scenario writes off and counts; cache hit releases the full reservation. Benchmark script `scripts/bench-reserve.ts` reports p50/p99 added latency and reserves/s on one wallet.

---

### Slice 7: Budgets and limits

**Goal:** monthly budgets per tenant and per API key: soft alert at 80%, hard block at 100%, exact under concurrency.

**Touches:** `billing/budgets/`, `ReservationService` (budget rows locked in the same transaction, fixed lock order), settle moves reserved → spent, alerts on threshold crossing (insert into `budget_alerts`, log + `X-Budget-Warning` header). **Removes** the old `monthlyBudgetUsd` flag path from `UsageJob`/`RateLimitGuard` (keep the column, mark deprecated, migrate its value into a tenant budget).

**Migrations:** `budgets`, `budget_periods` (+ CHECK), `budget_alerts`; data migration from `tenants.monthlyBudgetUsd`.

**Errors:** `402 {error:"budget_exceeded", scope:"api_key"|"tenant", budget_id, limit_credits, used_credits, resets_at, request_id}`.

**Acceptance:** 1,000 concurrent requests against a key budget allowing ~100 → spent never exceeds the limit; tenant budget and key budget interact correctly (whichever binds first); exactly one 80% alert per period under concurrency; new month → new period row, block lifts with no cron.

---

### Slice 8: Postpaid with Stripe (test mode)

**Goal:** postpaid tenants run against a credit limit, usage syncs to a Stripe Billing Meter in hourly windows, Stripe invoices come back into the ledger.

**Prereq (user):** free Stripe account, test-mode secret key in `.env` as `STRIPE_SECRET_KEY=sk_test_…` (startup **refuses `sk_live_`**), Stripe CLI optional (for webhooks; without it, invoice status is polled).

**Touches:** `billing/stripe/` with a `StripeGateway` interface: `RealStripeGateway` (official `stripe` npm SDK, free) and `FakeStripeGateway` (in-memory, used by all automated tests); customer + subscription provisioning on switch to postpaid; hourly `MeterSyncJob` (closed windows only, §4.5; identifier `{tenant}:{window_start}:{seq}`); webhook endpoint with signature verification → `stripe_webhook_inbox` (idempotent on `event.id`) → processor posts invoice / payment journals.

**Migrations:** `stripe_meter_pushes`, `stripe_webhook_inbox`, `invoices`; `billing_accounts` Stripe columns.

**Verify against Stripe docs during the slice:** meter event identifier dedupe window, maximum event age, value type (integer?), test clock support for advancing a billing period.

**Acceptance:** with the fake, pushing the same window twice sends one meter event; a failed push retries and doesn't double-count; replaying the same webhook 5× posts one journal; invoice → AR → payment postings balance. Manual: one end-to-end run against real Stripe test mode using a **test clock** to close a period and produce a real test invoice.

*Split point if the build chat runs long: 8a = meter sync, 8b = invoices + webhooks.*

---

### Slice 9: Reconciliation + drift report + fix

**Goal:** prove the books are right, find it when they aren't, fix it without editing history.

**Touches:** `billing/reconciliation/` (`ReconService` with one class per check, hourly job + `POST /api/v1/admin/recon/runs`), findings API, resolve actions, `scripts/inject-drift.ts` (test DB only; uses a session flag to bypass append-only triggers).

**Checks:** I1–I8 from §3.3, plus `reservation_stuck`, `event_without_charge`, `charge_mismatch` (re-rate vs stored), `ingest_conflict`, `meter_vs_ledger`, `invoice_vs_ledger`, `unknown_model_unbilled`.

**Fixes:** automatic only for **derived** data (recompute cached balance, re-settle an event that has no charge, release a stuck reservation, push a meter delta). Money corrections need an explicit admin `adjustment` entry with a memo, linked from the finding.

**Acceptance:** clean run on a large seeded history → 0 findings; inject K instances of each drift type → 100% detected, each with the right check code and delta; resolve → rerun → 0 open; timing for reconciling 100k events reported.

---

### Slice 10: Dashboard pages

**Goal:** four plain pages on the existing dashboard shell.

- **Wallet:** balance, reserved, credit limit (postpaid), recent grants, budgets with % bars and alert state.
- **Usage:** credits and tokens by model and by API key over a date range (new endpoint aggregating `usage_charges` joined to events).
- **Ledger:** keyset-paginated journal history with postings expandable per entry.
- **Drift report:** latest runs, open findings by check, resolve button (admin secret required).

**Acceptance:** each page works against seeded mock data, handles empty and error states, uses existing `api-client.ts` patterns. Screenshots go in `docs/plans/usage-billing-screens/`.

---

## 6. Numbers to measure (resume and interview)

Only claim what a script in the repo reproduces. Record results here as slices land.

| Metric | How | Result |
| --- | --- | --- |
| Ledger drift under concurrency | slice 6 test: 1,000 concurrent mixed requests × 20 runs; check I1–I7 | **Slice 5, ledger only, not the hot path** (`ledger-wallet.int-spec.ts`): 100-credit wallet, 500 parallel 1-credit reserve-shaped entries through `LedgerService`, 3 runs: each run exactly 100 succeed, 400 `InsufficientCredits`, 0 deadlock/contention errors; final available 0, reserved 100; I1 + I2 checks 0 rows. Wall time per run 150–189 ms (median ≈155 ms; two full `test:int` runs: 178/153/151 and 189/156/150 ms), MacBook (10 cores), local Homebrew PG 16, Prisma pool 21. Mixed run: 200 parallel grants + spends → 0 contention, balances = Σ postings, available ≥ 0 at every sample. **Slice 6b, hot path (`npm run test:concurrency`, two full runs A and B):** 20 runs × 1,000 mixed requests (success, fail_before, fail_after, client disconnect, overrun, cache hit, unpriced model; stream and non-stream; slow 0–200 ms; seeded), issued at once with ≤ 100 in flight (macOS somaxconn 128), each on a fresh wallet of 10 credits: 8,681 / 8,659 served, 9,519 / 9,550 `402` (44–53% per run), 965 / 965 `422`, 835 / 826 expected provider `503` (fail_before), **0 unexpected 5xx, 0 invariant violations (I1–I6, trial balance, reservations ↔ ledger), 0 held reservations after the sweep**, available = F − Σ(charge − write-off) exactly in every run. Service level: 20 × 1,000 concurrent `reserve()` on one wallet funded for 400 → exactly 400 / 600 / 0 other errors every run; all 400 settled or released concurrently, invariants hold. Wall time per HTTP run 8.6–17.7 s |
| Overspend events | same runs: count of `available < min_balance` (should be 0, DB-enforced) and overrun write-offs | **0 overspend samples in 40 runs** (balances sampled from a separate process, p99 gap ≤ 6.3 ms, max 24 ms; 111,061 + 107,023 samples). Write-offs only on `overrun` requests: 1,223 / 1,215 overruns charged above their reservation, 17,682,400 / 16,274,200 µcr written off once headroom ran out (runs A / B). Reproduce: `npm run test:concurrency` |
| Duplicate safety | replay all events 3× in shuffled order; compare balance snapshot hash | **All duplicate, books unchanged:** run 1's 506 / 486 events (incl. 5 cache warm-ups) replayed 3× in seeded shuffled order, 50 concurrent at a time → 1,518 / 1,458 `duplicate`, 0 inserted, 0 conflicts; `InvariantsService.snapshot()` hash identical before and after; rebuilt payloads hash to the stored `payload_hash`. Reproduce: `npm run test:concurrency` (replay test in `http-mix.conc-spec.ts`) |
| Hot-path cost of reservation | `bench-reserve.ts`: p50/p99 added latency, reserves/s on one wallet (MacBook, local PG) | **Reserve adds 1.35 ms p50 / 2.13 ms p99 uncontended; one wallet sustains 243–366 reserve + settle pairs/s** (1/10/50/100 workers: 366/334/255/243 pairs/s, reserve p50 1.35/14.6/104/250 ms, p99 2.1/23.6/224/290 ms; settle p50 1.4/14.7/80/144 ms). Redis Lua baseline: 4,678/25,821/28,127/39,693 /s, p50 0.11–1.19 ms. Apple M5, 10 cores, 16 GiB, PG 16.15, Redis 8.10.2, Prisma pool 20, 10 s per level. Reproduce: `npm run bench:reserve` (dev DB). See ADR-006 |
| Stream failure metering coverage | % of midway failures/disconnects that yield an event (target 100%), exact vs estimated split | **100%**: 675 / 677 midstream failures and 860 / 844 client disconnects across 20 runs each yielded exactly one event with the right outcome (runs A / B); all `estimated` (the mock sends usage only on its final chunk, which a failed or abandoned stream never reaches). Crash case: streams killed by SIGKILL yield **no** event by design; their reservations are expired and released (0 charged). Reproduce: `npm run test:concurrency` |
| Drift detection | `inject-drift.ts`: detection rate per drift type, false positives on clean data, time for 100k events | — |
| Stripe sync accuracy | Σ meter quantity vs Σ ledger revenue per period (fake + one real test-mode run) | — |
| Test count | before/after; unit vs integration vs concurrency | 514 unit before · after slice 1: 556 unit (39 suites) + 30 integration (3 suites) · after slice 2a: 599 unit (39 suites) + 39 integration (4 suites) · after slice 2b: 635 unit (40 suites, 3 skipped) + 39 integration (4 suites) · after slice 3: 700 unit (44 suites, 3 skipped) + 59 integration (5 suites, incl. a 200-concurrent-request run) · after slice 4: 768 unit (49 suites, 3 skipped; incl. a 600-case seeded property test of telescoped rating) + 72 integration (6 suites, incl. 100 concurrent `record()` calls across tier boundaries) · after the slice 4 fix-up: 783 unit (50 suites, 3 skipped) + 76 integration (6 suites) · after slice 5: 849 unit (54 suites, 3 skipped) + 104 integration (7 suites, incl. 3 × 500 parallel ledger entries and a 200-entry mixed run) · after slice 6a: 871 unit (57 suites, 3 skipped; incl. a 600-case seeded property test that the reservation bounds the charge) + 124 integration (8 suites, incl. 100 concurrent requests on a 60-credit wallet and 50 settle-vs-sweeper races) · after slice 6b: 888 unit (59 suites, 3 skipped) + 136 integration (9 suites; +12 invariant-check tests) + 45 concurrency (`npm run test:concurrency`, 4 suites: 20 HTTP runs + replay, 20 service runs, SIGKILL crash, 3 settle faults; not in `test:int` or CI) |

---

## 7. Out of scope (and why)

- Live-mode payments, tax, multi-currency, proration, plan changes, dunning, credit expiry.
- Self-serve top-ups via Stripe Checkout (admin grants are enough for the demo; a test-mode Checkout could be a stretch item after slice 10).
- Volume (all-units) tiers (D9), re-rating history, client `Idempotency-Key`.
- Per-user (`x-user-id`) billing; org/team hierarchy.
- Escrow sharding for hot wallets (documented in ADR-006, not built).
- Kafka/event sourcing frameworks: the Postgres append-only tables are the event log.
- Production deployment of any of this. AWS is not touched.

---

## 8. Change log

- 2026-12-19: plan written. User decisions: inject a default `max_tokens` cap (D5); Homebrew Postgres + `llmgateway_test` (D16); Stripe test account to be created (free) before slice 8.
- 2026-12-19: **slice 1 done** on `feat/billing-s1-mock-harness`. The build
  prompt superseded parts of §5 "Slice 1"; deviations:
  - Scenarios are **message directives** (`[[mock:fail_before]]`,
    `fail_after=N`, `slow=MS`, `no_usage`, `retryable_once`) in the last user
    message, not model names. Models are `mock-small` / `mock-large` (any
    `mock-*`), not `mock-default` / `mock-fail-*`.
  - Token maths: prompt = `ceil(chars/4)` (directives stripped), not UTF-8
    bytes/4 + 4 per message; completion = `max_tokens ?? 50`, no cap of 64.
  - **No `overrun` scenario yet** and no `MOCK_CHUNK_DELAY_MS` (replaced by
    `slow=MS`). Slice 6 must add `[[mock:overrun]]` before its overrun test.
    Slice 2 likely wants an abort-aware scenario too (mock observing `signal`).
  - Harness: `globalSetup` creates the DB if missing + `prisma migrate deploy`
    (not `migrate reset`); each test file truncates all app tables. Settings come
    from committed `.env.test`; `TEST_DATABASE_URL` / `TEST_REDIS_URL` override
    it. Guard is stricter than D16: Redis index must be exactly 15, and hosts
    must be local.
  - `fail_before` on a **stream** returns 200 + `{"error":true}` + `[DONE]`
    (headers are flushed before the generator runs). Non-stream returns 503.
  - Small refactor: `src/app.setup.ts` holds the global pipe/filter setup shared
    by `main.ts` and the test app. `tsconfig.json` now includes `test/` and the
    seed script (typecheck + lint); `tsconfig.build.json` is pinned to `src/`.
  - `'mock'` added to the provider-config DTO enum so admins can configure it.
  - Observed (expected, slice 2 scope): a `fail_after` stream is still recorded
    in `requests` as `success` with `promptTokens = 0`.
- 2026-12-19 (planning review of slice 1): two planning sessions had written this
  file; this version (the one slice 1 committed) is canonical. **D12 corrected to
  the user's decision: charge tokens delivered on midway provider errors and
  disconnects** (`charge_partial_on_provider_error` defaults to `true`). Slice 2
  gains: deferred `flushHeaders()` (pre-output stream failure → real 503),
  abort-aware mock `slow`, and a `test:int` CI job. Slice 2 branches from
  `feat/billing-s1-mock-harness` until slice 1 is merged to main.
- 2026-12-19: slice 2 split into **2a** (gateway side, mock only) and **2b** (real adapters) to fit one build chat each.
- 2026-12-19: **slice 2a done** on `feat/billing-s2a-token-capture` (branched from
  `feat/billing-s1-mock-harness`, which is not merged yet). Deviations from the
  build prompt / §5 "Slice 2":
  - `StreamOutcome.usage` is always set (not optional), and the outcome carries
    an extra `error?` (the provider error) so GatewayService can fill `errorCode`.
  - Pre-output stream failures are metered through `onComplete` (called with
    `error_before_output` just before `proxy()` rethrows), not by a separate
    catch in GatewayService. Still exactly one job per request.
  - `ProxyOptions` gains `abortController` and `estimatedPromptTokens`;
    GatewayService creates the controller and passes its signal to the adapter.
  - On disconnect, `iterator.return()` is called but not awaited, so an adapter
    that ignores the signal (real adapters until 2b) cannot hang the request.
    The abort plus a race on `next()` stop the gateway at once.
  - Estimates use `ceil(chars / 4)` as the build prompt says, not bytes/4 (§4.1).
    With the mock's `"tokN "` chunks this overestimates (5 chunks → 7 tokens).
  - Stream path no longer enqueues a cache job for partial (failed/abandoned)
    streams. Controller skips error mapping if headers were already sent.
  - `UsageRepository.createRequest` was replaced by `recordRequest` (one
    interactive transaction: raw `INSERT … ON CONFLICT (id) DO NOTHING`, then span
    + `usage_daily` only if inserted) and `insertRequestIfAbsent`.
  - Cost is now computed for **any** non-cached row with tokens > 0, as asked.
    This includes pre-output `error` rows (prompt estimate × input price), which
    slightly overstates analytics COGS, since providers usually do not bill a
    request that failed before output. Planning chat to decide whether `error`
    should be excluded.
  - `MockAdapter.abortObservations` (last 100) records each observed abort.
    Non-stream `complete()` does not take a signal (not in scope).
  - Slice 1's integration test for streamed `fail_before` now expects 503.
  - CI `integration` job is not in `build.needs` (kept minimal).
  - Manual check: slice 1's `mock-tenant` in `llmgateway_billing_dev` has a provider
    key encrypted with an unknown ENCRYPTION_KEY, so a second tenant
    `mock-tenant-s2a` was seeded (with the `.env.test` dummy key), and a
    `model_pricing` row for `mock/mock-small` was added to that dev DB. The
    integration tests insert the same price row into the test DB themselves.
- 2026-12-19 (planning review of 2a): **pre-output `error` rows get `costUsd = 0`**
  (tokens still recorded); providers don't bill calls that fail before
  generation. Implemented in 2b. Delivered-token estimate stays chars/4 until
  slice 6 revisits it (bytes/4 is the reservation *bound*, D6, not the estimate).
  2b also adds a reproducible manual-dev env (committed `.env.billing-dev`
  with dummy values, a start script, and a seed that re-encrypts the mock
  provider key and upserts mock `model_pricing`), because 2a hit a dev
  tenant whose key was encrypted with an unknown ENCRYPTION_KEY.
- 2026-12-19: **slice 2b done** on `feat/billing-s2b-adapter-usage` (branched from
  `feat/billing-s2a-token-capture`, not merged yet). Real adapters were tested
  with mocked SDKs only; there was no check against real providers (no paid
  calls). Deviations from the build prompt / §5 "Slice 2":
  - `StreamChunk.usage` is now `StreamChunkUsageUpdate` (`Partial<StreamChunkUsage>`)
    so a chunk can carry only `promptTokens`. `StreamOutcome.usage` stays complete.
  - When the done chunk carries usage but some field was never reported
    (e.g. Anthropic stream with no `message_delta`), the source is still
    `provider` and the missing field falls back to the estimate. Merge logic is
    an exported pure function `mergeUsage()` in `stream.service.ts`.
  - On abort, adapters also skip the final done chunk if the SDK stream ends
    without throwing, not only when it throws.
  - Anthropic: `message_start.usage.output_tokens` and the nullable
    `message_delta.usage.input_tokens` are ignored (prompt from `message_start`,
    completion from `message_delta`, as specified).
  - Gemini: `generateContentStream` also returns an aggregated `response`
    promise that rejects when the stream fails or is aborted. Nothing awaited it,
    so it was a latent unhandled rejection. The adapter now attaches a no-op catch.
  - UsageJob forces `costUsd = 0` for `status = 'error'` even if a non-zero cost
    was passed in. Budget check then adds 0.
  - `upsertMockTenant()` (shared with the integration helpers) now always
    rewrites the `mock` provider config with the current key; harmless for tests.
    The `model_pricing` upsert lives only in `seed-mock.ts` (the int-spec
    inserts its own price row), with fixed `validFrom = 2026-01-01T00:00Z` so
    re-runs hit the same row. Prices: mock-small 0.0005/0.0015, mock-large
    0.003/0.015 USD per 1k (input/output).
  - `dev:billing:*` scripts use `node -r dotenv/config` with `DOTENV_CONFIG_PATH`
    (dotenv is already a dependency; no `dotenv-cli`). `prisma migrate deploy`
    does not create the DB, so the README keeps a `createdb` step. The README's
    old "Manual testing with the mock" section (random `ENCRYPTION_KEY`, the cause
    of 2a's stranded tenant) was replaced by "Billing dev environment".
  - Acceptance 4 ("HTTP 429 through StreamService and the controller") is a unit
    spec (`gateway/stream-provider-errors.spec.ts`): each real adapter with its
    SDK mocked, the real `StreamService` and the real `GatewayController`, with a
    stand-in for `GatewayService.completeStream` (same adapter → proxy wiring).
    Real adapters can't run in integration tests without paid keys.
  - Integration: `fail_before` tests (stream and non-stream) now also assert
    `costUsd = 0`. No other int changes were needed.
  - Manual check: `llmgateway_billing_dev` dropped and recreated, then README
    steps only (no manual DB edits); slice 1/2a dev tenants are gone.
- 2026-12-19 (planning review of 2b): accepted as built. Decisions for **slice 3**:
  - **Defect 3 got quieter, not fixed, in 2a:** with `ON CONFLICT (id) DO NOTHING`
    a reused client `X-Request-Id` now *silently drops* the second call's
    metering (free call), and a non-UUID id still fails the `::uuid` cast.
    Slice 3 fixes it by keying `requests.id` and `usage_events.id` on the
    server-generated `usageEventId`.
  - `usageEventId` is generated in `RequestIdMiddleware` (one extra line, same
    place as the request id) rather than a new middleware, and echoed as
    response header `X-Usage-Event-Id` (support + recon lookups).
  - **Billing tables use snake_case columns** (`@map`/`@@map`), unlike the
    existing camelCase tables: later slices are raw-SQL heavy. Enum-like
    columns are `text` + `CHECK`, not Postgres enums (easier to evolve).
  - `usage_events` is append-only (trigger blocks UPDATE/DELETE; tests clean up
    with `TRUNCATE`, which row triggers don't see).
  - Scope of metering: an event for every request that reaches
    `GatewayService` or is a cache hit. Requests rejected by guards/validation
    (401, 429 rate limit, 400) are not metered: no provider call happened.
    Gateway errors before the provider call (no provider configured, decrypt
    failure) map to `provider_error_before_output` with 0 tokens.
  - The retry queue is **Bull v4** (`billing-settle`, `jobId = usageEventId`),
    not BullMQ. If Redis is also down, the event is logged as structured JSON
    and lost until the slice 6 sweeper / slice 9 recon (`requests` vs
    `usage_events`) catches it. Accepted; an outbox is out of scope.
  - Clock-skew clamp from §4.5 lands in slice 3 (`clock_skew_clamped bool`).
- 2026-12-19 (slice 3 built, branch `feat/billing-s3-usage-events`): usage
  events on every path. Deviations and notes for review:
  - **"After the response" is one rule on every path:** `UsageRecorder.recordAfterResponse(res, event)`
    registers on `res` 'finish' / 'close' (or `setImmediate` if already over)
    and never runs synchronously. The stream path still calls it from
    `onComplete`; for `error_before_output` (onComplete runs before the
    controller sends the 503) the insert therefore waits for that 503 too.
  - **`completed_at` is clamped with `occurred_at`** when skew is detected
    (same gateway clock); the prompt only named `occurred_at`. The hash is of
    the event as sent, so a replay of a clamped event is still `duplicate`.
  - **`client_request_id` is NULL when the client sent no `X-Request-Id`**
    (not the generated echo id), and is cut to 128 chars (the echoed header is
    unchanged). Request strings (`model`, `requested_model`, `provider`) are
    also cut to their column widths so an over-long model name cannot make
    the insert fail forever.
  - **Extra guards in the schema:** CHECKs for tokens ≥ 0, cost ≥ 0, hex hash,
    and `cache_hit = (outcome = 'cache_hit')`; `usage_ingest_conflicts` is
    unique on `(usage_event_id, incoming_payload_hash)` so a replayed conflict
    is logged once; FKs use `ON DELETE RESTRICT`.
  - **Duplicate check is a PK lookup without tenant scope** (documented in the
    repository): the id is a global key and a cross-tenant reuse must surface
    as a conflict, which it does.
  - **Enqueue timeout:** `billing-settle` `queue.add` is raced against a 2s
    (unref'd, cleared) timer, because Bull/ioredis queue commands offline and
    would otherwise hang rather than fail when Redis is down.
  - **Pre-provider gateway errors** (routing, no provider config, decrypt,
    unknown provider) write a usage event (`provider` = `unknown` if routing
    failed) but still write **no `requests` row**, as before: `UsageJob` is
    unchanged. Slice 9 recon (`requests` vs `usage_events`) must expect that.
  - `UsageJobData.requestId` was renamed to `usageEventId` (+ `clientRequestId`).
    Jobs already queued in an old format would fail; only local queues exist.
  - The request log API does not expose `clientRequestId` yet (shape kept).
  - **Concurrency test:** 200 requests issued at once, client capped at 100
    sockets, because macOS `kern.ipc.somaxconn = 128` resets 200 simultaneous
    connects (ECONNRESET). Result: 200 rows, 200 distinct ids.
  - **Found, not fixed (out of scope):** guards run before the ValidationPipe,
    so a body RateLimitGuard cannot read (`messages` not an array, no `model`,
    empty body) returns **500** instead of 400. Not metered either way (test
    covers it). `--detectOpenHandles`: the 3 open handles are
    `ProviderStatusService.checkProvider`'s uncleared probe timeout (T28, not
    billing).
  - Manual check (`llmgateway_billing_dev`, mock only): 10 mixed calls → 10
    events, each with a `requests` row of the same id; a script bug first sent
    7 empty bodies (500 from the guard) and those left no events.
- 2026-12-19 (planning review of slice 3): accepted as built. Notes for later slices:
  - Slice 9 recon must expect gateway errors before the provider call to have a
    `usage_events` row but no `requests` row, and must list `billing-settle` jobs
    that exhausted their 10 attempts (Bull keeps failed jobs) as findings.
  - Found and left outside billing: RateLimitGuard returns 500 on unparseable
    bodies (guards run before validation), and `ProviderStatusService`'s probe
    timer is never cleared (the jest open-handle warning).
- 2026-12-19: decisions for **slice 4** (planning review of slice 3):
  - **D2 revised:** no global `TOKENS_PER_CREDIT`; tokens-per-credit is derived
    per model from the card price.
  - **Telescoped rounding** (see slice 4 design), so the order-independence
    property holds exactly, not just within n µcr.
  - `record()` becomes one transaction: insert the event; only if inserted,
    lock or create the `usage_period_totals` row (`INSERT … ON CONFLICT DO
    UPDATE … RETURNING` the before values), rate, insert `usage_charges`, add
    to the totals. A duplicate or conflict changes nothing.
  - Periods are UTC calendar months of `occurred_at`.
  - Charges: success, midstream and disconnect are billable (D12; the
    `charge_partial_on_provider_error` switch waits for `billing_accounts` in
    slice 6). Pre-output errors, cache hits and unknown models get a charge row
    with `billable = false` and 0 µcr, so I4 (one charge per event) holds.
    Only billable tokens advance `usage_period_totals`.
  - No backfill of slice 3 events in this slice; the dev DB is recreated, and
    unrated events become a slice 9 recon check.
- 2026-12-20 (slice 4 built, branch `feat/billing-s4-rating`): rate cards and
  rating. Deviations and notes for review:
  - **The base / markup split is not the prompt's `ceilBase` telescope.** With
    independently rounded `ceilBase(T)` and `ceilTotal(T)`, `ceilTotal − ceilBase`
    is not monotone in T, so one event's markup line can be −1 µcr (0.5 µcr/token,
    2000 bps, period total 2 → 3 tokens: base 1, total 0). No telescoped split can
    keep both Σ base = ceilBase(S) and markup ≥ 0 on every event, because that one
    event forces both. Built instead: total = ceilTotal telescoped (unchanged, the
    money); cumulative base(T) = floor(ceilTotal(T) × 10000 / (10000 + m)),
    markup(T) = ceilTotal(T) − base(T). Both are non-decreasing functions of
    ceilTotal(T), so every line is ≥ 0 with no clamp, and Σ lines over any order of
    events equals the cumulative lines of the sum exactly. Σ base lies in
    [ceilBase(S) − 1, ceilBase(S)], and equals ceilBase(S) when markup is 0. The
    property test (600 cases) asserts all of this; a golden test pins the
    counterexample. **Proposed D-change for the planning chat:** state the base
    line as "the pre-markup part of the rounded total".
  - **Immutability trigger has a same-transaction exception:** a version is frozen
    once `effective_from <= now()` *unless* the current transaction created it
    (`xmin = pg_current_xact_id()::xid`). That is what lets a version and its items
    be inserted together, and lets the seed write the backdated (2026-01-01) default
    version. The DB does not police the effective_from of an INSERT; the API
    enforces "future only" against the DB clock. An UPDATE that would move a future
    version to a non-future effective_from is also rejected.
  - **A model is priced by a card version only if it has both directions.** The
    admin API rejects a model with one direction (422), and rating and the tenant
    view treat a one-direction model as unpriced (fall back to the default). A
    version is a complete price list: models it omits are not priced by that card
    (on the default card they become `unknown_model`). The manual check shows this:
    v2 of the default card priced only mock-small.
  - **Lookup order in `record()`:** price lookup (read) → `usage_period_totals` upsert
    (row lock) → charge insert. Unknown models and non-billable outcomes never touch
    the totals. `zero_tokens` is decided before the lookup, so a 0-token event for
    an unpriced model is `zero_tokens`, not `unknown_model`. Non-billable charges
    store `rate_card_version_id = NULL`.
  - **Extra DB guards:** CHECKs `billable = (non_billable_reason IS NULL)`,
    non-billable → total 0, billable → version id NOT NULL, version ≥ 1. FKs to
    tenants on rate_cards, usage_period_totals and usage_charges (ON DELETE RESTRICT).
  - **Interactive transaction limits** for `record()`: maxWait 10s, timeout 15s
    (Prisma defaults are 2s/5s; 100 concurrent events on one totals row queue on
    the pool and the row lock).
  - **Tenant view** (`GET /api/v1/billing/rate-card`) returns, per model:
    `credits_per_1k_tokens` (list price, 6 decimals), `credits_per_1k_tokens_with_markup`
    (exact, up to 10 decimals), `tokens_per_credit` (D2: 1e9 / ucr_per_1k, 6 decimals
    truncated, null for a free tier) and `tokens_per_credit_with_markup`, plus
    `usd_per_credit`. Admin version lists return `ucr_per_1k_tokens` as an integer
    string (BIGINT-safe) next to `credits_per_1k_tokens`.
  - **Admin extras:** `GET /api/v1/admin/rate-cards` (list cards; finds the default
    card id); 404 for an unknown tenant or card; 409 for a second tenant card or a
    second version at the same effective_from; 400 (ValidationPipe) for malformed
    DTOs such as markup_bps > 100000; 422 only for tier rules and a non-future
    effective_from.
  - `USD_PER_CREDIT` is a Joi **string** (plain decimal, > 0, default "0.001"), so
    no float ever touches it. `DEFAULT_MARKUP_BPS` is read and validated by the seed
    only (it is not server config).
  - Prisma models were added for the five tables. The partial unique index for the
    single default card is hand-written SQL that Prisma does not model, so a future
    `prisma migrate dev` diff would want to drop it; we only use `migrate deploy`.
  - No change to `model_pricing` / CostCalculator / analytics (COGS only).
  - Manual check (`llmgateway_billing_dev` recreated, mock only): 5 calls on v1,
    version 2 scheduled 4s ahead through the admin API, 5 calls on v2 → 10 events,
    10 charges, totals = billable tokens only.
- 2026-12-20 (planning review of slice 4): accepted, with one fix-up.
  - **The planning chat's slice 4 maths was wrong** and the build chat caught it:
    telescoping `ceilBase` and `ceilTotal` separately can give a −1 µcr markup
    line. Adopted design: the total telescopes on `C(T) = ceilTotal(T)`; base
    line `= floor(C·10000/(10000+m))`, markup `= C − base`. Both are
    non-decreasing in T, so every line is ≥ 0. Σ total is exact; Σ base is
    within 1 µcr of `ceilBase(S)`. The base line is defined as "the pre-markup
    part of the rounded total".
  - **Fix-up (same slice):** a version is a complete price list, so a version
    that omits a model silently made it `unknown_model` on the default card,
    i.e. free (the slice 4 manual run did exactly this to mock-large). The versions
    API now rejects (422) a version that omits any model priced in the card's
    latest version unless it is listed in `remove_models`, and requires
    `effective_from` after the latest version's (append-only timeline).
  - Accepted limitation: the xmin exception lets a DB-level actor who updated a
    future version in the same transaction move it into the past. History
    (already-effective versions) cannot be rewritten; the API can't do it.
  - **Slice 6 must fail closed:** reserve rejects a call to an unpriced model
    (no rate card item) with a clear 4xx before the provider is called.
    `unknown_model` charges stay only as a recon signal for events that slip
    through (e.g. a version change between reserve and settle cannot cause
    this, because settle uses the reservation's version).
  - Slice 6 lock order inside `record()`: wallet accounts → budgets →
    `usage_period_totals` (today slice 4 locks totals first; slice 6 must
    move the ledger step ahead of the totals upsert, per §4.3).
  - Prisma does not model the single-default partial index; the repo uses
    `migrate deploy` only. A `prisma migrate dev` would drop it.
- 2026-12-20 (build chat, slice 4 fix-up): done on `feat/billing-s4-rating`.
  Unit 783 + int 76/76 (×2). The check is `checkVersionTimeline`
  (`billing/rating/version-timeline.ts`, pure) run as a guard inside
  `RateCardRepository.createVersion`'s transaction, after the card row
  `FOR UPDATE` and the future check. Manual run: a v2 without mock-large → 422
  naming it; v2 with mock-large → mock-large after T billed on v2. Deviations:
  - "Latest" = greatest `effective_from` (= highest version number, now that
    the timeline is append-only).
  - The equal-`effective_from` 409 (`rate_card_version_exists`) is gone: an equal
    `effective_from` is "not later than the latest" → 422 like an earlier one. The
    unique index stays as a backstop. Two concurrent creates at the same time:
    one 201, one 422.
  - A `remove_models` entry that is also priced in `items` → 422 (contradictory).
    On a card with no versions, any `remove_models` entry → 422.
  - The 422 body adds `missing_models: [{provider, model}]` (machine-readable)
    next to `message`. All problems are reported together.
  - Removal is per (provider, model), both directions. Dropping only one
    direction is already rejected by the both-directions rule.
- 2026-12-20: decisions for **slice 5**:
  - **Account balances are maintained by a trigger on `ledger_postings` INSERT**
    (not by `LedgerService` UPDATEs), so I2 holds even for raw SQL. The same
    trigger rejects a posting whose account belongs to another tenant than
    the entry. `LedgerService` inserts postings sorted by account id, which
    fixes the lock order. The CHECK on `ledger_accounts` then makes
    overspend a constraint violation, mapped to a typed `InsufficientCredits` error.
  - Sign convention: posting `amount` + = debit, − = credit; balance is in
    the account's normal-side orientation (`customer_available`,
    `customer_reserved`, `revenue_usage` are credit-normal; `grants`,
    `accounts_receivable`, `stripe_cash`, `write_off`, `refunds` debit-normal).
  - Deferred constraint triggers: every entry balances to 0 and has ≥ 2 postings.
  - Provisioning is idempotent (`ensureTenantLedger`): run by the migration
    backfill, on tenant creation, and lazily on grant/wallet reads.
  - Grant replay with the same key returns the original entry; same key with a
    different amount or tenant → 409.
- 2026-12-20 (slice 5 built, branch `feat/billing-s5-ledger-wallet`, from
  `feat/billing-s4-rating` because slice 4 is not merged): ledger + wallet, not
  wired into the request path. Unit 783 → 849, int 76 → 104 (×2). Deviations and
  notes for review:
  - **Balance trigger is AFTER INSERT and locks with `FOR NO KEY UPDATE`, not
    `FOR UPDATE`.** Acceptance 4 caught it: the posting's FK check on
    `account_id` runs first (RI triggers sort before ours) and holds
    `FOR KEY SHARE` on the account row; `FOR UPDATE` conflicts with that, so
    two concurrent postings deadlocked until `deadlock_timeout`. 500 parallel
    reserves took 28 s and most hit the Prisma pool timeout. `NO KEY UPDATE`
    (what a plain UPDATE takes) still serialises writers per account and is
    compatible with FK key-share locks: 500 entries now take ~155 ms. Lock
    order stays "postings sorted by account id" (one multi-row INSERT; AFTER
    row triggers fire in row order).
  - **The trigger checks `min_balance` itself under that lock** and raises
    `check_violation` (23514) with `CONSTRAINT = ledger_accounts_min_balance_check`
    and a `key=value` message (account, code, balance, change, min).
    `LedgerService` parses it for `available_credits` (balance − min of the
    failing account) and `required_credits`; the 402 body also names the
    `account`. The table CHECK stays as the backstop (then available is read
    fresh). Prisma reports raw failures as P2010 with the SQLSTATE in
    `meta.code`; COMMIT-time failures (deferred triggers) arrive as unknown
    request errors and are left as 500s (they mean a bug, not a customer error).
  - **Extra DB guards (not in the prompt):** `ledger_accounts` BEFORE UPDATE
    guard: `balance`/`version` change only from inside the posting trigger
    (`pg_trigger_depth() >= 2`), `tenant_id`/`code`/`normal_side` are immutable,
    `min_balance` may change (slice 8); DELETE on `ledger_accounts` blocked;
    `reverses_entry_id` is a composite FK `(reverses_entry_id, tenant_id)` →
    `journal_entries(id, tenant_id)` (same-tenant reversals); `request_hash` hex
    CHECK; index on `ledger_postings(entry_id)` for the deferred check. Without
    the guard a direct `UPDATE … SET balance` would break I2 silently. **Slice 9's
    `inject-drift.ts` must disable `ledger_accounts_guard`** (the table owner can
    `ALTER TABLE … DISABLE TRIGGER` inside a transaction, as the drift test does),
    not use a session flag.
  - **request_hash covers** tenant, kind, postings (sorted by code, amounts as
    strings), reference, memo, `effectiveAt` only when given, `reversesEntryId`.
    So same key + different memo is also 409, and a key reused by another tenant
    is 409. `LedgerService` rejects an entry that names one account twice
    (every §3.2 shape uses distinct accounts).
  - **Typed errors:** `InsufficientCreditsError` 402 `insufficient_credits`
    (also raised if `customer_reserved` would go negative, which in slice 6 would
    mean a release/settle bug); `IdempotencyConflictError` 409
    `idempotency_conflict` (+ `entry_id`); `LedgerContentionError` 503
    `ledger_contention`, `retryable: true`, reason `deadlock` (40P01/P2034),
    `serialization_failure` (40001) or `transaction_timeout` (P2028); no retry.
    After any of them **a caller-supplied transaction is aborted**: slice 6 must
    roll back (or post under a SAVEPOINT if it needs to continue).
    `LedgerNotProvisionedError` if the tenant has no accounts: `post()` does not
    provision; grant and wallet reads do.
  - **Provisioning:** `TenantsRepository.create(data, afterCreate)` runs the
    insert and `ensureTenantLedger` in one transaction (a provisioning failure
    rolls the tenant back; tested). `TenantsModule` imports `LedgerModule` (no
    cycle: `LedgerModule` only needs the global Prisma). The seed
    (`upsertMockTenant`) still creates tenants directly, so dev/test tenants get
    their ledger lazily; in the manual run the mock tenant was provisioned on its
    first grant (migrate ran before seed, so the backfill had no tenants).
  - **API details:** grant amount regex = at most 12 integer digits and 6
    decimals (µcr fits BIGINT with headroom); `"0"` passes the DTO and is 422
    `invalid_amount`; bad tenant id 400 (ParseUUIDPipe); a wrong admin secret is
    403 (AdminGuard), no header 401. Ledger entries return postings as
    `{account, side, amount}` (absolute credits, debits first) and include
    `idempotency_key`; default page 20, max 100; the cursor carries `posted_at`
    in epoch **microseconds** (a ms cursor would skip/repeat entries posted in
    one transaction, which share `posted_at`; tested with 10 such entries).
    Wallet `min_balance` is null-able in the shape but always set for
    `customer_available`.
  - Prisma models were added for the four tables; the composite reversal FK is
    hand-written SQL Prisma does not model (a `migrate dev` diff would drop it,
    like slice 4's partial index). `billing_accounts.updated_at` has no update
    trigger yet (nothing updates the row in slice 5).
  - I1/I2 checks: `findUnbalancedEntries` / `findBalanceDrift` in
    `billing/ledger/ledger-invariants.ts` (read-only, optional tenant filter),
    for slice 9. A test proves the drift check is not vacuous.
  - Journal-shape helpers (`billing/ledger/journal-shapes.ts`): grant, reserve,
    release, settle A ≤ R (zero lines left out). The overrun shape is slice 6's.
  - **Proposed D-change (D3):** "Wallet spend uses a single UPDATE … guarded by a
    CHECK" → "Account balances are maintained by an AFTER INSERT trigger on
    `ledger_postings` (row lock `FOR NO KEY UPDATE`, postings sorted by account
    id); the CHECK `balance >= min_balance` makes overspend a constraint
    violation." §4.3's lock-order line should name the wallet accounts in
    account-id order.
  - Manual check (`llmgateway_billing_dev` recreated, mock only): grant 50 → 201;
    repeat → 200 `replayed: true`, same id; same key with 60 → 409; wallet
    `"50.000000"`; ledger 1 entry; `customer_available` and `grants` = 50000000 µcr.
- 2026-12-20 (planning review of slice 5): accepted. `FOR NO KEY UPDATE` in the
  posting trigger is correct (the posting's FK check already holds `FOR KEY
  SHARE` on the account; `FOR UPDATE` would deadlock). Accepted limitation:
  the `ledger_accounts` guard allows balance changes at trigger depth ≥ 2, so a
  future trigger could bypass it; only the posting trigger does that today.
- 2026-12-20: **slice 6 split into 6a (all logic + functional tests) and 6b
  (proof and measurement, in a fresh chat so the proof is written by a chat
  that did not write the code).** Decisions for slice 6 (override §3.1/§5 where
  they differ):
  - **Reserve in GatewayService, not a guard.** After validation, routing and a
    cache miss; before the provider call. A guard runs before validation (the
    500-on-malformed-body bug) and before routing, so it can't know the
    resolved model's price. Cache hits take no reservation (charged 0, D12)
    and no wallet lock.
  - **Fail closed:** no rate-card price for the resolved model → `422
    model_not_priced` before the provider call.
  - Reservation = proven upper bound: prompt bound (UTF-8 bytes + 8/message,
    D6) and `max_tokens` (request value, else `billing_accounts.default_max_tokens`
    injected and sent to the provider, D5), priced with the rating functions at
    the current period totals (non-increasing tiers make that an upper bound),
    plus 1 µcr per direction for telescoped rounding. Property-tested.
  - Settle uses the **reservation's** `rate_card_version_id` (§4.4).
  - **Lock order** in every billing transaction: the tenant's ledger accounts
    (sorted by id, `FOR NO KEY UPDATE`) → reservation row → budgets (slice 7)
    → `usage_period_totals`. The settle transaction locks the accounts
    explicitly first. The sweeper uses the same order.
  - Settle shapes: A ≤ R, overrun (headroom then `write_off`), A = 0 → release;
    no reservation or an expired one → direct settle from `customer_available`
    (headroom, then `write_off`). Zero-amount postings are omitted.
  - `charge_partial_on_provider_error = false` → `provider_error_midstream` is
    non-billable with reason `partial_waived`. Disconnects are always charged
    (D12).
  - Headers: `X-Credits-Reserved` and `X-Credits-Available` (after the
    reservation). **`X-Credits-Charged` is dropped:** settle runs after the
    response, so the charge is not known when headers go out. The charge is
    visible via the ledger API, keyed by `X-Usage-Event-Id`.
  - Enforcement is always on (no off switch; a switch is a bypass). Test and
    dev seeds grant credits. Existing tenants need a grant; this is documented.
  - Sweeper: `@nestjs/schedule` cron every minute → per expired `held`
    reservation, one transaction in lock order, `SKIP LOCKED`; status
    `expired` + release entry. `RESERVATION_TTL_SECONDS` defaults to 900.
  - I4 is amended: every **billable** charge has exactly one settle journal
    (`usage_charges.journal_entry_id`, CHECK added `NOT VALID` for pre-slice-6
    rows).
- 2026-12-20: **slice 6a built** on `feat/billing-s6a-reserve-settle` (from
  `feat/billing-s5-ledger-wallet`, which is not merged into main). Unit 849 →
  871 (57 suites, 3 skipped); `test:int` 104 → 124 (8 suites), two full runs
  green; tsc, `lint:ci`, build green. What was built, per the decisions above:
  - `reservations` table (migration `20261220130000_billing_reservations`):
    `usage_event_id` UNIQUE (no FK: the event is written after the response),
    `amount_ucr > 0`, the bounds used, status `held|settled|released|expired`,
    `expires_at`, `resolved_at` (NULL ⇔ held), `written_off_ucr` (only on
    settled), `reserve_entry_id` composite FK to `journal_entries(id,
    tenant_id)`; partial index on held rows by `expires_at` for the sweeper.
    `usage_charges.journal_entry_id` (composite FK) + the I4 CHECK `NOT VALID`;
    reason CHECK now also allows `partial_waived` and `zero_amount`.
  - `ReservationService.reserve()` (`billing/reservations/`) runs in
    `GatewayService` after routing and the adapter lookup, before the API-key
    decrypt and the provider call. One transaction: lock the tenant's accounts
    (id order, `FOR NO KEY UPDATE`) → post `reserve:{usage_event_id}` → insert
    the reservation. `reservationBound()` = `rateEvent()` at the current period
    totals with the prompt bound and `max_tokens`, + 2 µcr; the injected
    `max_tokens` is what is sent to the provider.
  - `SettlementService.settle()` (`billing/settlement/`) replaces the slice-4
    `UsageRater.chargeEvent()` call inside `UsageRecorder.record()`: same
    transaction as the event insert, lock order accounts → reservation →
    period totals; pure `planSettlement()` picks release / settle / overrun /
    direct. Idempotency keys `settle:{id}`, `release:{id}`, `expire:{res id}`.
  - `ReservationSweeper`: `@Cron` every minute adds a `reservation-sweep` Bull
    job; `sweepOnce()` expires up to 500 overdue held reservations, one
    transaction each, `FOR UPDATE SKIP LOCKED` after the account locks.
  - Mock: `[[mock:overrun=N]]` returns `max_tokens + N` completion tokens.
    Seeds (`seedMockBilling`) provision the ledger, set
    `default_max_tokens = 50` and grant 1,000 credits (`MOCK_SEED_CREDITS` env
    overrides it in `seed-mock.ts`); test helper `seedMockTenant(…, { credits })`.
  - **Deviations / additions:**
    - New non-billable reason **`zero_amount`**: a billable outcome that rates
      to 0 µcr (e.g. 0 tokens) has no settle journal, so I4 would fail; it is
      recorded as non-billable instead.
    - **Adapter lookup before reserve:** routing and `adapterRegistry.get()`
      run first, so an unregistered/disabled provider stays 404 (metered, no
      reservation). The API-key decrypt runs after reserve; its failure is
      metered as a pre-output error and the settle releases the reservation.
    - `X-Credits-Available` is **spendable** (available − min_balance) after
      the reservation, same as the wallet's `spendable`.
    - A held reservation past `expires_at` is settled normally if the settle
      gets the lock first (the TTL only matters to the sweeper). If the sweeper
      wins, the event is direct-settled. Tested 50× each way.
    - Extra DB guard `reservations_guard`: no DELETE, immutable identity/amount
      /`expires_at` columns, terminal status cannot change. `usage_charges`
      FK is composite with `tenant_id`.
    - `UsageRater` is now `rate(db, event, periodStart, price)`; the price
      (reservation's version via `findVersionPrice`, else effective card) is
      chosen by the settlement. Its old unit tests were rewritten.
    - Mock seeds set `default_max_tokens = 50`, so mock responses now always
      have `finish_reason: "length"` and 50 completion tokens unless the
      request sets `max_tokens`.
    - No model output-limit table: `max_tokens` is not capped at the model's
      limit (TODO in `reservation.service.ts`).
    - `scripts/seed-dev.ts` is not changed: real-provider dev tenants need a
      grant (README).
    - Tests: `usage-events` "no provider config" case reworked (the default
      card now has no price for it → 422); token-capture/usage-events seed a
      default rate card and pin `model_pricing.valid_from`; `drainQueues()`
      also waits for idle DB backends (settle runs after the response).
  - Manual check (`llmgateway_billing_dev` recreated, mock only,
    `MOCK_SEED_CREDITS=1`): success 200 with `X-Credits-Reserved: 0.100202`,
    `X-Credits-Available: 0.899798`; overrun (`overrun=30`, R 0.112202,
    A 0.145800) took 0.033598 from headroom; 8 more 200s, then 402
    `insufficient_credits` (required 0.098402, available 0.032800); unknown
    model → 422 `model_not_priced`. Ledger: grants 1,000,000 = revenue
    967,200 + available 32,800 µcr, reserved 0; 10 reservations settled,
    0 written off.
- 2026-12-20: **Stripe accounts are invite-only in India** (Stripe support page),
  so a test-mode account may not be available. Decision for slice 8: build it
  fully behind a `BillingProviderGateway` port, with (1) `FakeStripeGateway`
  for automated tests, (2) the real Stripe adapter (official `stripe` SDK),
  contract-tested against `stripe-mock` (Homebrew, no Docker; slice 8 first
  checks that it supports `/v1/billing/meter_events`, else it falls back to
  the fake), with webhook signature verification exercised via the SDK's
  `generateTestHeaderString`, and (3) an optional real test-mode run if the
  user gets an invite or Developer-role access to someone's account. No
  signing up under another country. The §6 "Stripe sync accuracy" row then
  reads "fake + stripe-mock contract" unless (3) happens.
- 2026-12-20 (planning review of 6a): accepted. §3.1 flow and I4 updated to
  match the slice 6 decisions (reserve in GatewayService after the cache miss;
  `X-Credits-Charged` dropped; I4 covers billable charges only). Checked:
  the cache key is computed from the original body in CacheInterceptor and
  passed through, so `max_tokens` injection does not break cache hits (a
  change to `default_max_tokens` can serve answers cached under the old
  default; accepted). Decisions for **6b**: invariant checks are production
  code in `billing/invariants/` (slice 9 recon reuses them); the headline run
  is `npm run test:concurrency` (not part of `test:int`); a real SIGKILL crash
  test on a child process; a Redis Lua check-and-decrement baseline in the
  bench so the §4.3 comparison is measured, not asserted; a bug found by 6b
  is fixed in its own `fix(billing)` commit and reported.

- 2026-12-21: **slice 6b built** on `feat/billing-s6b-proof` (from
  `feat/billing-s6a-reserve-settle`, not merged into main). Unit 871 → 888
  (59 suites, 3 skipped); `test:int` 124 → 136 (9 suites), two full runs
  green; `npm run test:concurrency` 45/45, two full runs green (plus a
  pre-run, also 45/45); tsc, `lint:ci`, build green. **No bug found in the
  money path.** What was built:
  - `billing/invariants/` (`InvariantsService`, repository SQL, pure row
    mappers): I1, I2, I3 (available < min and reserved < 0), I4 (event without
    charge; billable charge without a settle journal, with a non-settle
    journal or a revenue credit ≠ total; non-billable charge with a journal or
    settle entry), I5 (held past `expires_at` + grace), I6, trial balance,
    reservations ↔ ledger (reserve entry kind/event/amount; per status exactly
    one settle / release / expire entry with matching `customer_reserved`
    amount and `write_off` = `written_off_ucr`; an expired reservation may
    have a late direct settle that leaves reserved alone), `snapshot()`.
    Stable check codes (`I1_unbalanced_entry` … `reservation_ledger_mismatch`).
    The slice 5 SQL moved out of `ledger/ledger-invariants.ts` (deleted);
    the int helpers call the service. Each check is provoked in
    `invariants.int-spec.ts`; I1–I3 are first shown blocked by the DB and then
    provoked inside a rolled-back transaction with the trigger/CHECK switched
    off (defence in depth).
  - `npm run test:concurrency` (`test/jest-concurrency.json`, `*.conc-spec.ts`,
    runs `npm run build` first for the crash test): `http-mix` (§B headline
    + §C replay), `service-reserve`, `crash` (§D1), `settle-faults` (§D2–4).
    `CONCURRENCY_RUNS` (20), `CONCURRENCY_REQUESTS` (1,000),
    `CONCURRENCY_FUND_CREDITS` (10, calibrated for 40–60% 402s).
  - `npm run bench:reserve` (`scripts/bench-reserve.ts`): guarded to
    `llmgateway_billing_dev` + Redis DB 14; ADR-006 has the table.
  - Crash test (SIGKILL), runs A / B: 50 streams (slow=100, 20 chunks); the
    child was killed 123 ms in with 25 streaming and 25 not yet started;
    28 / 30 reservations held, 0 events; after a restart (cwd = empty temp
    dir, free port, `RESERVATION_TTL_SECONDS=5`) the **restarted process's own
    cron sweeper** expired and released all of them in 39.6 / 20.0 s; customer
    charged 0 for them; invariants hold.
  - Settle faults: D2 one-shot failure → the `billing-settle` job settles it
    once (2 settle calls, 1 entry). D3 permanent failure → reservation expired
    and released by `sweepOnce()`, no event, customer charged 0 (3 failed
    attempts before the sweep). D4 failure, sweep, then retry → direct settle
    with no `customer_reserved` posting, reserved 0 (retry lands ≈ 4.1 s in).
  - **Deviations:**
    - **"No 5xx" is "no unexpected 5xx".** The requested mix includes
      `fail_before`, which by the slice 2a design returns a real **503
      `provider_unavailable`** (also non-stream `fail_after`). The run asserts
      every 5xx is a well-formed 503 on such a request and fails on any other
      5xx; 835 / 826 such 503s, 0 others.
    - **Service-level variant is phased:** 1,000 concurrent `reserve()` first,
      then all held reservations settled/released concurrently. Interleaving
      settles would refund R − A mid-run, so "exactly the affordable count"
      would not be exact.
    - **Sampling:** every ~2.5 ms from a forked process with its own
      connection (the in-process app saturates the test process's event
      loop). p99 gap ≤ 6.3 ms; the max gap was 24 ms once in run A (13.1 ms
      max in run B; 128 ms once in the pre-run), i.e. not strictly ≤ 20 ms
      every time on a saturated laptop. The gap is reported, not asserted;
      the floor itself is a DB constraint.
    - **D1 sweeps via the restarted child's cron** (waits up to 100 s),
      not `sweepOnce()`. The TTL is set on both children because it is fixed
      at reserve time. In both runs nothing had completed before the kill (all
      50 fire at once), so "completed but event lost" did not occur.
    - **D3 "permanent"** = the job's backoff (10 attempts ≈ 17 min) is cut
      short by removing the Bull job after the sweep. In production it ends in
      Bull's failed set: **slice 9 recon case** (failed `billing-settle` jobs,
      and `requests` vs `usage_events`).
    - **Bench "reserves/s" counts reserve + release pairs**, released through
      the real settle transaction (`record()` of a pre-output-failure event),
      so each iteration appends a usage event, a reservation and two entries
      to the dev DB. The script exits explicitly: an open handle in the app
      context (the provider-status probe timer, already noted in slice 3)
      kept the process alive after printing.
    - HTTP runs include 5 cache-warming calls per tenant in the money identity
      (`available = F − Σ_billable(total − written_off)`, reserved 0,
      `revenue_usage = Σ total`, `write_off = Σ written_off`).
    - The first ever D4 run (before the step log existed) stalled for ~16 min
      and failed waiting for the retried event; that is close to the full
      10-attempt backoff (1,023 s). It did not reproduce in 5 isolated loops
      or 3 full suite runs. Not explained; the file now has a 120 s per-test
      timeout and logs D4's steps, so a recurrence shows where it stops.
    - `test:int` run 1 of 6b had **one intermittent failure in an unchanged
      6a test** (`reservations.int-spec.ts`, "the response headers are credit
      strings…": the supertest response had no `X-Usage-Event-Id`, which
      RequestIdMiddleware sets on every response, so the response likely did
      not come from the app; suspected macOS ephemeral-port overlap between
      supertest's `listen(0)` on `::` and a `127.0.0.1` listener elsewhere,
      unverified). Not reproduced in 4 isolated runs of that file or in the
      next full runs; left as is (6a code, not billing logic).
  - **Findings for planning:**
    - **One hot wallet is ~10× slower than §4.3 assumed:** 243–366 reserve +
      settle pairs/s (each transaction holds the tenant's account locks across
      ~8 Prisma round trips, ~1.4 ms). Proposed next steps in ADR-006 (shorten
      the lock hold, then escrow sharding).
    - Proposed D-change (D4): add "Measured cost: ADR-006 (≈1.4 ms p50
      uncontended; one wallet ≈ 250–370 requests/s)".
    - Proposed: a slice 9 recon check for failed `billing-settle` jobs (D3),
      and that recon reuses `InvariantsService` check codes.
- 2026-12-21 (planning review of 6b): **one wallet sustains ~250–370
  reserve+release loops/s, ~10× below §4.3's guess**, because reserve and
  settle hold the tenant's account locks across ~8 round trips. Postgres stays
  (ADR-006), but slice 7 would add budget locks to the same transactions,
  so **slice 6c comes first**: do every read that doesn't need the lock
  (ensureTenantLedger, billing defaults, period totals for the bound, rate-card
  lookup) before locking, and collapse the locked part into as few statements
  as possible (one SQL function call or a single CTE per transaction). Target:
  ≥ 3× single-wallet throughput at 10–100 workers, same invariants, same
  `test:concurrency` results. Also: root-cause the `test:int` run that got a
  response without `X-Usage-Event-Id` and the D4 16-minute stall (~= the full
  Bull backoff), or prove they're harness issues; flakes in a money test suite
  are not left open.
  - Accepted as proven: zero invariant violations, zero overspend samples,
    100% metering of midstream failures and disconnects, I9 replay identical,
    SIGKILL mid-stream → all reservations expired and released, 0 charged.
  - Known gap, unchanged: "response finished, event lost before insert" (no
    outbox) → the sweeper releases, so the customer isn't charged (revenue
    leak); slice 9 recon flags it against `requests`.
  - Slice 9 must: list failed `billing-settle` jobs as findings and reuse the
    `InvariantsService` check codes.

- 2026-12-24: **public demo** (`feat/public-demo`, not a billing slice; see
  `docs/deploy.md`). Proposed narrowing of D14 for planning review: demo
  tenants (`tenants."isDemo"`, set at insert, immutable by trigger) are deleted
  whole after 24 h by `demo_purge_tenant()`. The append-only and no-delete
  triggers on `usage_events`, `usage_charges`, `journal_entries`,
  `ledger_postings`, `ledger_accounts` and `reservations` allow a DELETE only
  inside that function, only for that demo tenant; UPDATE stays blocked for
  everyone and real tenants are unchanged. Removing a tenant with all its
  events, charges, entries and accounts leaves I1–I6, the trial balance and
  reservations ↔ ledger with nothing to disagree about (proved in
  `test/integration/demo.int-spec.ts` with `InvariantsService.runAll()`).
  Also fixed: the Gemini adapter now sends the reserved `max_tokens` as
  `maxOutputTokens` (it sent no limit before, so a Gemini reservation was not
  an upper bound on output).
