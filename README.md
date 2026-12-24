# High-Concurrency Flash-Sale Engine

A solo, manually coded (no AI code-gen) order-processing backend engineered from first principles to survive extreme flash-sale traffic spikes with **zero overselling**, **zero lost orders**, and **measurable throughput gains** at every iteration.

**Headline Result:** Evolved a naive `POST /purchase` endpoint from **~184 req/s** (with ghost orders under timeouts) to **6,192 orders/s** batch drain throughput—backed by atomic Valkey Lua gating, Valkey Streams, crash recovery, and live observability.

![Throughput Evolution](./assets/throughput_jump.png)

---

## Final Architecture

```mermaid
flowchart LR
    Client([Client]) -->|POST /purchase| API[Express API]
    API --> RL[Valkey Rate Limiter]
    RL --> Lua[Atomic Lua Script\nIdempotency + Stock + XADD]
    Lua -->|202 Accepted| Client
    Lua -->|orders:stream| Stream[(Valkey Stream)]
    Stream -->|XREADGROUP\nBATCH 250| Worker[Worker Pool\nUNNEST Batching]
    Worker -->|COMMIT| PG[(PostgreSQL)]
    Worker -.->|XAUTOCLAIM / Retry Cap| DLQ[(orders:dlq)]
    Client -->|GET /orders/:key| API
    API -.->|Valkey-first + PG fallback| PG
```

---

## 7-Phase Evolution

Every architectural layer was added only after benchmarking and breaking the previous stage:

| Phase | Bottleneck / Failure Mode | Solution Implemented | Result |
| :--- | :--- | :--- | :--- |
| **1. PG Baseline** | Concurrent `SELECT` → `UPDATE` caused overselling; timeouts caused 500 "ghost orders". | `SELECT ... FOR UPDATE` row locking + `Idempotency-Key` (`23505`). | Zero overselling; hard ceiling at **~184 req/s**. |
| **2. Rate Limiting** | Single user could flood the DB connection pool. | Valkey fixed-window rate limiter (`429` + `Retry-After`). | Blocked excess traffic in memory before Postgres. |
| **3. Lua Stock Gate** | Sold-out requests still hit Postgres, wasting connections. | Atomic `DECREMENT_STOCK_LUA` script in Valkey. | **>2× faster** rejection path (`450 req/s`), but winners still choked `pg.Pool`. |
| **4. Async Write-Back** | Synchronous Postgres writes capped HTTP throughput. | Valkey Streams (`orders:stream`) + `202 Accepted` + `worker.js` consumer group. | Decoupled HTTP (`333–400 req/s` via `autocannon`) from DB writes. |
| **5. Crash Recovery** | Worker crashes stranded messages in PEL; bad rows blocked batches. | `XAUTOCLAIM`, `XPENDING` retry cap (`3`), `orders:dlq`, graceful `SIGINT`/`SIGTERM`. | Zero lost orders across forced DB outages and mid-burst kills. |
| **6. Batch Scaling** | Per-order transactions hit Postgres `fsync`/round-trip limits. | `UNNEST` bulk inserts (`purchaseBatch`) + deterministic `ORDER BY id` locking + sequential fallback. | **6,192 orders/s** on a 10,000-order backlog (single hot SKU). |
| **7. Observability** | Clients had no way to track `202` orders; no visibility into queue lag. | `GET /orders/:key` (Valkey-first + PG fallback), `GET /metrics`, selective stock refunds, `DELCONSUMER`. | Live lag/pool visibility and self-healing status polling. |

---

## Core Guarantees

- **Zero Overselling:** Stock is atomically gated in Valkey via Lua and double-enforced by PostgreSQL `CHECK (quantity >= 0)` and `SELECT ... FOR UPDATE`.
- **End-to-End Idempotency:** Checked in Valkey before stock decrement (preventing false `409`s on retries) and enforced by a `UNIQUE` constraint on `orders.idempotency_key`.
- **Crash & Poison-Pill Resilience:** Unacknowledged messages are reclaimed via `XAUTOCLAIM`; permanent data errors (`23503`, `23514`, `22P02`) route to `orders:dlq` (`XADD` before `XACK`) and selectively refund Valkey stock.
- **Clean Lifecycle:** Workers drain in-flight batches on `SIGINT`/`SIGTERM`, deregister via `XGROUP DELCONSUMER`, and close pools cleanly.

---

## Tech Stack & Project Structure

- **Runtime & API:** Node.js (ESM, `--env-file=.env`), Express
- **Data Stores:** PostgreSQL 17 (`pg.Pool`), Valkey 8 (`ioredis`, Streams, Lua)
- **Infrastructure:** Docker Compose (`postgres:17-alpine`, `valkey/valkey:8-alpine`)

```text
├── index.js                  # Express API (/purchase, /orders/:key, /metrics, /health)
├── worker.js                 # Stream consumer (UNNEST batching, XAUTOCLAIM, DLQ, refunds)
├── db.js                     # pg.Pool, purchase(), purchaseBatch(), getPoolStats()
├── valkey.js                 # ioredis client, atomic Lua reservation script
├── keys.js                   # Centralized Valkey stream, group, and key contracts
├── middleware/rateLimiter.js # Valkey fixed-window rate limiter
├── schema.sql / seed.sql     # Relational schema and 1,000-user seed
├── bench.ps1 / reset.bat     # PowerShell benchmark & environment reset scripts
└── BENCHMARKS.md             # Full latency percentiles, failure tests, and hardware specs
```

---

## Quick Start (Windows / PowerShell)

1. **Start PostgreSQL and Valkey:**
   ```powershell
   docker compose up -d
   ```

2. **Initialize schema & seed 1,000 users:**
   ```powershell
   Get-Content schema.sql | docker exec -i flashsale_pg psql -U admin -d flashsale
   Get-Content seed.sql   | docker exec -i flashsale_pg psql -U admin -d flashsale
   ```

3. **Reset state and start the API + Worker (separate terminals):**
   ```powershell
   .\reset.bat 500
   node --env-file=.env index.js
   node --env-file=.env worker.js
   ```

4. **Run the 10,000-order worker drain benchmark:**
   ```powershell
   .\bench.ps1
   ```

See **[BENCHMARKS.md](./BENCHMARKS.md)** for full methodology, percentile breakdowns, and failure-mode test results.