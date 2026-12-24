# Benchmarks & Failure-Mode Verification

## Test Environment
- **CPU:** AMD Ryzen 5 4600H (6 cores / 12 threads)
- **RAM:** 8 GB
- **OS:** Windows 11 (Docker Desktop / WSL2)
- **Datastores:** `postgres:17-alpine` (`pg.Pool` max: `10`), `valkey/valkey:8-alpine`
- **Methodology Note:** Early runs used raw `Promise.all(fetch(...))` (`tests/benchmark.js`), which hit Windows ephemeral socket overhead at 1,000 concurrency. Phase 4+ HTTP tests switched to `autocannon` (keep-alive connections), and Phase 6 worker drain tests used `bench.ps1` (pre-spawning workers on an empty stream before pipeline-filling 10,000 orders).

---

## 1. Synchronous Path: Postgres Baseline vs. Valkey Lua Gate (Phases 1–3)

*(TO) = Realistic timeouts enabled (`connectionTimeoutMillis: 2000`, client timeout `3000 ms`).*

| Scenario | Concurrency | Stock | Wall Clock (ms) | Throughput (req/s) | Goodput (`201`/s) | Status Breakdown |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **PG Only** | 500 | 5 | 2,704.49 | 184.88 | — | `201`: 5, `409`: 495 |
| **Valkey Lua** | 500 | 5 | **1,110.92** | **450.08** | — | `201`: 5, `409`: 494, `500`: 1 |
| **PG Only** | 1,000 | 5 | 5,435.41 | 183.98 | — | `201`: 5, `409`: 995 |
| **Valkey Lua** | 1,000 | 5 | **2,541.12** | **393.53** | — | `201`: 5, `409`: 995 |
| **PG Only (TO)** | 500 | 500 | 3,272.14 | 152.80 | ~60.21 | `201`: 197, `ERR`: 303 |
| **Valkey Lua (TO)** | 500 | 500 | 3,158.42 | 158.31 | **~77.57** | `201`: 245, `500`: 81, `ERR`: 174 |
| **PG Only (TO)** | 1,000 | 500 | 3,708.51 | 269.65 | ~16.72 | `201`: 62, `ERR`: 938 |
| **Valkey Lua (TO)** | 1,000 | 500 | 3,491.57 | 286.40 | **~36.09** | `201`: 126, `409`: 40, `ERR`: 834 |

![Phase 1 Ghost Orders](./assets/ghost_orders.png)

**Key Takeaways:**
- **Ghost Orders Discovered (Phase 1):** On the 1,000-request PG-only timeout run, the client recorded only `62` `201`s and `938` errors—yet `SELECT COUNT(*) FROM orders` returned **500 committed rows**. Aborted client sockets did not cancel in-flight Postgres transactions.
- **Why Lua Alone Wasn't Enough (Phase 3):** Valkey cut low-stock wall time by **>2×** by rejecting 99.5% of traffic in memory, but when stock was high (`500`), all winning requests still piled onto the 10-connection Postgres pool simultaneously.

---

## 2. Asynchronous HTTP Ingestion (Phase 4)

Decoupled `POST /purchase` from Postgres using Valkey Streams (`orders:stream`), returning `202 Accepted`.

| Load Tool | Concurrency / Total | Wall Clock | Throughput | p50 | p99 | Max | Outcomes |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `benchmark.js` | 500 / 500 | 2,615 ms | 191.2 req/s | 2,479 ms | 2,613 ms | 2,614 ms | 500 × `202` |
| `benchmark.js` | 1,000 / 1,000 | 4,931 ms | 202.8 req/s | 4,636 ms | 4,918 ms | 4,931 ms | 500 × `202`, 500 × `409` |
| `autocannon` | 100 keep-alive / 1,000 | **3,090 ms** | **333–400 req/s** | **237 ms** | **423 ms** | **434 ms** | 1,000 × `202` |

**Key Takeaway:** Zero `500`s and zero timeouts. `XPENDING` drained to `0` and Postgres row counts matched `202` responses 1:1.

---

## 3. Worker Drain & Batch Scaling (Phase 6)

**Workload:** 10,000 pre-queued orders targeting a **single hot SKU (`cup`)**, `0` pending, `0` DLQ.

| Configuration | Drain Time | Throughput | Active Workers |
| :--- | :--- | :--- | :--- |
| `1 worker / COUNT 100` | 2.812 s | 3,556 orders/s | 1 / 1 |
| `2 workers / COUNT 100` | 1.980 s | 5,051 orders/s (+42%) | 2 / 2 |
| **`1 worker / COUNT 250`** | **1.615 s** | **6,192 orders/s** | **1 / 1** |
| `2 workers / COUNT 250` | 1.670 s | 5,988 orders/s | 2 / 2 |

**Key Takeaway:** Moving from `1w` to `2w` at `COUNT 100` gained +42% by overlapping JS/Valkey network gaps with Postgres commits. At `COUNT 250`, however, `2w` became slightly *slower* than `1w`—exposing the **single hot-row `SELECT ... FOR UPDATE` serialization ceiling** inside PostgreSQL.

---

## 4. Fault-Tolerance & Observability Verification (Phases 5 & 7)

- **Database Outage & DLQ Routing:** Stopped `flashsale_pg` mid-run; orders entered PEL, retried 3× (`MIN_IDLE_MS = 5000`), routed to `orders:dlq` with `reason: ECONNREFUSED`, and cleared `XPENDING` to `0`.
- **Mid-Burst Graceful Shutdown:** Sent `Ctrl+C` (`SIGINT`) to `worker.js` under load; `419` orders committed cleanly with `0` stranded PEL entries, and `DELCONSUMER` removed the stopped worker from `XINFO CONSUMERS`.
- **Selective Stock Refund:** Triggered a `23503` FK violation (`user: 12345`); worker routed 1 entry to `orders:dlq`, updated `GET /orders/:key` to `FAILED`, and refunded `stock:cup` back to its original count.