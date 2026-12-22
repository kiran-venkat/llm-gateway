# ADR-006: Synchronous Credit Reservation in Postgres on the Hot Path

**Status:** Accepted  
**Date:** 2026-12-21  
**Deciders:** Core team (billing slice 6; measured in slice 6b)  
**Supersedes:** [ADR-002](ADR-002-async-bullmq-tail.md), for the reserve step only

## Context

ADR-002 says nothing on the request path waits for a database write: all
bookkeeping runs after the response, through a queue. Billing breaks that for
one step on purpose. A prepaid customer must never spend credit they do not
have, and "overspend is impossible" cannot be checked asynchronously: by the
time an async job notices, the provider has already been called and paid.

So before the provider call, the gateway reserves an upper bound of the
call's price (prompt bound + the `max_tokens` it sends, priced at the current
tier, plan D4–D6). After the response it settles the real amount and releases
the rest (plan §3.1). The question is where that reserve lives and what it
costs.

Two candidates (plan §4.3):

1. **Postgres:** one transaction locks the tenant's ledger accounts (sorted by
   id, `FOR NO KEY UPDATE`), posts the reserve journal entry (the posting
   trigger applies the balance and enforces `balance >= min_balance`), and
   inserts the `reservations` row.
2. **Redis Lua:** an atomic script on one key: `GET`, compare, `DECRBY`.

## Decision

**Reserve synchronously in Postgres, in the same database and transaction
style as the ledger.** `ReservationService.reserve()` runs in
`GatewayService` after routing and the cache check and before the provider
call (CLAUDE.md, billing slice 6a). Settle, overrun, direct settle and release
run in `SettlementService.settle()` inside `UsageRecorder.record()`'s
transaction, after the response (that part stays ADR-002 style). A sweeper
expires reservations whose event never arrives.

Redis is not used for money.

## Measured cost

`npm run bench:reserve` (`scripts/bench-reserve.ts`), against
`llmgateway_billing_dev` and Redis DB 14. One wallet; each worker loops the
real `ReservationService.reserve()` and then releases through the real settle
transaction (`UsageRecorder.record()` of a pre-output-failure event). "Pairs/s"
counts completed reserve + settle loops. Reserve latency is the wall time
`reserve()` takes, as the request path sees it (pool wait included). 2 s
warm-up, 10 s measured per level, Prisma pool pinned at
`connection_limit=20`. Info logging was off; in production `reserve()` also
writes one JSON log line, which these numbers do not include.

Machine: Apple M5, 10 cores, 16 GiB RAM, Node v26.10.0, PostgreSQL 16.15
(Homebrew), Redis 8.10.2, all local.

**Postgres (production path)**

| workers | pairs/s | reserve p50 ms | reserve p95 ms | reserve p99 ms | settle p50 ms | settle p99 ms | errors |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 366 | 1.35 | 1.63 | 2.13 | 1.42 | 2.14 | 0 |
| 10 | 334 | 14.62 | 18.51 | 23.63 | 14.68 | 24.22 | 0 |
| 50 | 255 | 103.80 | 153.80 | 224.31 | 79.70 | 156.43 | 0 |
| 100 | 243 | 249.97 | 279.95 | 290.11 | 144.42 | 189.05 | 0 |

**Redis Lua baseline (bench only, not production code)**

| workers | pairs/s | reserve p50 ms | reserve p95 ms | reserve p99 ms | release p50 ms | release p99 ms | errors |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 4,678 | 0.11 | 0.14 | 0.15 | 0.10 | 0.15 | 0 |
| 10 | 25,821 | 0.14 | 0.30 | 0.76 | 0.14 | 0.75 | 0 |
| 50 | 28,127 | 0.71 | 1.23 | 3.45 | 0.64 | 3.05 | 0 |
| 100 | 39,693 | 1.19 | 1.55 | 1.97 | 0.99 | 1.74 | 0 |

What the numbers say:

- **Uncontended, a reserve adds about 1.4 ms (p50) and 2.1 ms (p99)** to a
  request. A provider call takes hundreds of milliseconds, so this is small.
- **One wallet tops out at roughly 250–370 reserve + settle pairs per
  second.** Both transactions hold the tenant's account locks for their whole
  duration, about 1.4 ms each (around eight Prisma round trips), so one
  wallet serializes at about 2.8 ms per request. Past that, extra
  concurrency only queues: at 100 workers, reserve p50 is 250 ms, nearly all
  of it waiting for the lock or a pooled connection.
- The plan guessed "roughly 1–5k reserves/s" for Postgres (§4.3). **That was
  wrong by about 10×** for this implementation. The real limit is the lock
  hold time across Prisma round trips, not row-lock throughput as such.
- Redis Lua is 13× faster single-threaded and over 100× faster at 100
  workers, with sub-millisecond latency.

## Why Postgres anyway

| | Postgres (chosen) | Redis Lua |
| --- | --- | --- |
| Durability | WAL, synchronous commit: a committed reserve survives a crash | AOF `everysec` can lose about 1 s of writes; a failover can lose more |
| Same transaction as the ledger | Yes: the reserve entry, the balance change and the reservation row commit or roll back together | No: a second write to Postgres is needed, so the counter and the ledger drift by design and must be reconciled forever |
| Overspend guard | A database invariant (`CHECK` + posting trigger); holds even for code that bypasses the service | An application promise in a script; a bug or a lost write silently breaks it |
| Failure mode under load | Latency grows (lock queue) | Money is lost or double-spent after a failover |
| Measured throughput, one wallet | 250–370 pairs/s | 4.7k–40k/s |

One wallet's throughput is bounded by that tenant's own LLM call rate. At a
few hundred milliseconds per provider call, 300 reserves per second means
about 100 calls in flight on one wallet at all times. That is well beyond a
typical tenant, and the cost below that is about 1.4 ms per request.
Correctness and one source of truth are worth more than the extra headroom,
and the slice 6b proofs depend on them: 20 × 1,000 concurrent mixed requests,
a real SIGKILL mid-stream, settle failures and a 3× replay, all with zero
invariant violations and zero overspend samples (see the plan, §6).

## Consequences

**Good:**
- Overspend is a database constraint, not an application promise.
- Reserve, settle and the ledger are one source of truth. Reconciliation
  (slice 9) compares Postgres with Postgres.
- A crash between reserve and settle loses no money. The sweeper releases the
  reservation (measured in the SIGKILL test).

**Costs and limits:**
- Every metered request takes about 1.4 ms more (p50, uncontended) and one
  pooled connection for the reserve.
- **A single hot wallet caps out at about 250–370 requests/s** on this
  hardware, and latency rises steeply past that. This is a per-tenant
  limit; different tenants do not contend.
- Hitting it means one of these next steps, in order:
  1. Shorten the lock hold: read the billing defaults, period totals and
     price before taking the account locks, and run the locked part as one
     SQL statement or function, not about eight Prisma round trips.
  2. **Escrow sharding** (plan §4.3, §7): move blocks of credit into N
     sub-wallets, still in Postgres, so N reserves proceed in parallel.
  3. Not Redis.

## Affected modules

- `src/modules/billing/reservations/`: `ReservationService.reserve()` and the
  sweeper
- `src/modules/billing/settlement/`: settle, overrun, direct settle, release
- `src/modules/gateway/gateway.service.ts`: the call site, after routing and
  before the provider call
- `src/modules/billing/invariants/`: the checks that prove the result
  (`InvariantsService`)
- `scripts/bench-reserve.ts`: this ADR's numbers
