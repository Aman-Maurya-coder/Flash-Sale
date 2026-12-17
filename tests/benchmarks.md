# Flash-Sale Engine Benchmarks

## 1. Baseline: PostgreSQL Row-Level Locking (`SELECT ... FOR UPDATE`)

**Architecture:** Node.js + Express + Dockerized PostgreSQL (`pg.Pool`, default `max: 10` connections).  
**Concurrency Control:** Pessimistic row-level locking (`SELECT ... FOR UPDATE`) + `Idempotency-Key` unique constraint.

---

### Test A: Low Stock, No Timeouts (Read/Rollback-Heavy)
* **Stock (`quantity`):** 5
* **`pg.Pool` `connectionTimeoutMillis`:** `0` (infinite wait)
* **Client `fetch` timeout:** Default (5 minutes)

| Concurrency | Wall Clock (ms) | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Status Codes |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **50** | 852.90 | 58.62 | 723.82 | 847.95 | 852.83 | 852.83 | `201`: 5, `409`: 45 |
| **100** | 1120.47 | 89.25 | 892.65 | 1111.89 | 1119.82 | 1120.90 | `201`: 5, `409`: 95 |
| **500** | 2704.49 | 184.88 | 2067.05 | 2635.46 | 2694.75 | 2704.39 | `201`: 5, `409`: 495 |
| **1000** | 5435.41 | 183.98 | 4276.92 | 5310.47 | 5418.90 | 5435.37 | `201`: 5, `409`: 995 |

**Observations:**
* Zero overselling and zero server errors across all tiers.
* Throughput hit a hard ceiling at **~184 req/s** between 500 and 1,000 requests; doubling load doubled every latency percentile.
* Because 995/1,000 requests hit `quantity = 0` and immediately ran `ROLLBACK`, Postgres avoided disk `fsync` overhead for most requests.

---

### Test B: High Stock, Realistic Timeouts (Write-Heavy Contention)
* **Stock (`quantity`):** 500
* **`pg.Pool` `connectionTimeoutMillis`:** `2000` ms
* **Client `fetch` timeout:** `3000` ms (`AbortSignal.timeout(3000)`)

| Concurrency | Wall Clock (ms) | Throughput (req/s) | Goodput (`201`/s) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Status Codes |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **500** | 3272.14 | 152.80 | ~60.21 | 3042.58 | 3255.53 | 3268.81 | 3272.16 | `201`: 197, `ERR`: 303 |
| **1000** | 3708.51 | 269.65 | ~16.72 | 3469.52 | 3752.31 | 3759.13 | 3759.88 | `201`: 62, `ERR`: 938 |

**Observations:**
* **Throughput Collapse:** Doubling load from 500 to 1,000 caused successful orders (`201`) to drop from **197** down to **62** (goodput collapsed from ~60 orders/s to ~16.7 orders/s) due to hot-row lock contention and `pg.Pool` queueing.
* **Ghost Orders:** Even though the 1,000-request test reported only `62` HTTP `201` responses and `938` client timeouts, `SELECT COUNT(*) FROM orders WHERE status = 'confirmed'` returned **500 rows**. Client-side aborts did not cancel in-flight Express/Postgres transactions, proving why idempotency keys and offloading hot-row contention to Redis are required.
---

## 2. Valkey Rate Limiter + Atomic Lua Inventory Gate

**Architecture:** Node.js + Express + Dockerized Valkey (`ioredis`) + Dockerized PostgreSQL (`pg.Pool`, `max: 10`).  
**Concurrency Control:** Fixed-window rate limiter in Valkey + atomic Lua script (`DECREMENT_STOCK_LUA`) gating inventory in memory before hitting PostgreSQL, with compensating `INCR` on DB failure or duplicate `Idempotency-Key`.

---

### Test A: Low Stock, No Timeouts (Valkey Absorbing Excess Traffic)
* **Stock (`quantity`):** 5 (synced in both Valkey and Postgres)
* **Users:** Unique `user_id` per request (`1..N`)

| Concurrency | Wall Clock (ms) | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Status Codes |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **500** | 1110.92 | 450.08 | 982.19 | 1116.14 | 1117.78 | 1117.88 | `201`: 5, `409`: 494, `500`: 1* |
| **1000** | 2541.12 | 393.53 | 2434.59 | 2541.42 | 2542.46 | 2542.90 | `201`: 5, `409`: 995 |

*\*The single `500` in the 500-req run was a `23503` FK error (`user_id = 0`) that verified the compensating `valkey.incr` refunded the reserved unit so all 5 valid orders still succeeded.*

**vs. Postgres-Only Baseline (`quantity = 5`):**
* **500 reqs:** Wall clock dropped **2704 ms → 1111 ms** (**2.43x faster**); throughput jumped **184.88 → 450.08 req/s** (**+143%**).
* **1000 reqs:** Wall clock dropped **5435 ms → 2541 ms** (**2.14x faster**); throughput jumped **183.98 → 393.53 req/s** (**+114%**).

---

### Test B: High Stock, Realistic Timeouts (Synchronous Write Bottleneck)
* **Stock (`quantity`):** 500 (synced in both Valkey and Postgres)
* **`pg.Pool` `connectionTimeoutMillis`:** `2000` ms
* **Client `fetch` timeout:** `3000` ms (`AbortSignal.timeout(3000)`)

| Concurrency | Wall Clock (ms) | Throughput (req/s) | Goodput (`201`/s) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Status Codes |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **500** | 3158.42 | 158.31 | ~77.57 | 2776.26 | 3142.41 | 3151.53 | 3158.40 | `201`: 245, `500`: 81, `ERR`: 174 |
| **1000** | 3491.57 | 286.40 | ~36.09 | 3238.66 | 3464.79 | 3483.19 | 3491.34 | `201`: 126, `409`: 40, `ERR`: 834 |

**Observations:**
* **Goodput Doubled Under Stress:** On the 1,000-request stress test, successful `201` orders doubled from **62 → 126** (~16.7 → ~36.1 orders/s) because Valkey rejected excess traffic in memory.
* **Remaining Bottleneck:** The 500 *winning* requests that pass the Lua script still execute synchronous Postgres transactions against the same hot row, exhausting the 10-connection `pg.Pool` and triggering `2000 ms` pool timeouts (`81` HTTP `500`s) and `3000 ms` client aborts.
* **Next Optimization:** Decouple stock reservation from DB persistence using a write-back queue (Valkey Streams/Lists + background worker) returning `202 Accepted`.

## Phase 4: Asynchronous Write-Back (Valkey Streams + Background Worker)

**Architecture:** `POST /purchase` atomically decrements stock and appends to `orders:stream` via a Valkey Lua script, returning `202 Accepted` immediately. A decoupled `worker.js` process consumes the stream via `XREADGROUP`, persists orders to PostgreSQL (`db.js`), and acknowledges processed entries with `XACK`.

### Results

| Load Tool | Concurrency / Total | Wall Clock | Throughput | p50 | p99 | Max | Outcomes |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `benchmark.js` (`Promise.all`) | 500 / 500 (Run 1) | 3,031 ms | 165.0 req/s | 2,776 ms | 3,030 ms | 3,031 ms | 500 × `202` |
| `benchmark.js` (`Promise.all`) | 500 / 500 (Run 2) | 2,615 ms | 191.2 req/s | 2,479 ms | 2,613 ms | 2,614 ms | 500 × `202` |
| `benchmark.js` (`Promise.all`) | 1,000 / 1,000 (Run 1) | 4,931 ms | 202.8 req/s | 4,636 ms | 4,918 ms | 4,931 ms | 500 × `202`, 500 × `409` |
| `benchmark.js` (`Promise.all`) | 1,000 / 1,000 (Run 2) | 5,254 ms | 190.3 req/s | 4,777 ms | 5,251 ms | 5,254 ms | 500 × `202`, 500 × `409` |
| `autocannon` (100 keep-alive) | 100 / 1,000 | **3,090 ms** | **333–400 req/s** | **237 ms** | **423 ms** | **434 ms** | 1,000 × `202` |

### Key Takeaways
- **Client-side bottleneck exposed:** Switching from raw `Promise.all` bursts (`benchmark.js`) to persistent HTTP keep-alive connections (`autocannon`) cut p50 latency by **19.5×** (4,636 ms → 237 ms) and max latency by **11.3×** (4,931 ms → 434 ms).
- **Consistency verified:** Across all runs, `orders` row count matched accepted `202` responses, `items.quantity` decremented cleanly with zero overselling, and `XPENDING orders:stream order_workers` drained to `0`.
- **Remaining ceiling:** Throughput plateaus around ~400 req/s locally due to Windows Docker Desktop's localhost-to-WSL2 network bridge and single-process Node execution.