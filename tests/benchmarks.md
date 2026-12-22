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

## Phase 6: Horizontal Scaling & Batch Processing (`feat/horizontal-scaling`)

### Changes Implemented
- **Atomic Batch DB Writes (`db.js`):** Added `purchaseBatch(orders)` using PostgreSQL `UNNEST` with `ON CONFLICT DO NOTHING` for bulk inserts and `SELECT ... FOR UPDATE` with deterministic `ORDER BY id` to prevent deadlocks.
- **Batched Stream Consumer (`worker.js`):** Updated `XREADGROUP` to consume configurable batches (`BATCH_SIZE`, default `100`), bulk-acknowledge with `XACK ...messageIds`, and fall back to `processSequentially(messages)` on permanent data errors (`23503`, `23514`, `22P02`, `INVALID_ITEM`) to fast-track poison pills to `orders:dlq`.
- **Transient Backoff:** Added 1-second backoff (`sleep(1000)`) and single-line error logging (`getErrorReason`) for transient DB outages (`ECONNREFUSED` / `AggregateError`), while keeping sequential `XAUTOCLAIM` (`MIN_IDLE_MS = 5000`, `MAX_RETRIES = 3`) for crash recovery.
- **Automated Worker Benchmark (`bench.ps1`):** Pre-spawns workers on an empty stream to avoid startup skew, pipeline-fills `orders:stream` directly, and verifies Postgres `drain_sec`, `XPENDING`, `orders:dlq`, and `XINFO CONSUMERS` (`ActiveWorkers`).

### 1,000-Order Batch-Size Progression (Single Worker, Hot SKU: `cup`)

| Test Mode | Workers | `BATCH_SIZE` | Transactions | `drain_sec` | ~Orders/sec | Notes |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| Live HTTP (`autocannon`) | 1 | `10` | 100 | `3.004s` | ~333/s | Queue-limited by API ingestion (~3.09s) |
| Pre-filled Backlog | 1 | `10` | 100 | `1.162s` | ~861/s | Baseline batched worker throughput |
| Pre-filled Backlog | 1 | `50` | 20 | `0.475s` | ~2,105/s | ~2.4x speedup from 5x fewer commits/fsyncs |
| Pre-filled Backlog | 1 | `100` | 10 | `0.274s` | ~3,650/s* | ~4.2x faster than `COUNT 10` |

*\*`drain_sec` is measured via `MAX(created_at) - MIN(created_at)` in Postgres, which stamps transaction start time (`NOW()`) and omits the final batch's execution duration (~30 ms at `COUNT 100`).*

### 10,000-Order Scaling Matrix (`bench.ps1`, Single Hot SKU: `cup`)

| Config | Orders | `DrainSec` | `FillPlusDrain` | `OrdersPerSec` | `ActiveWorkers` | `Pending` | `DLQ` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `1w / COUNT 100` | 10,000 | `2.812s` | `3.443s` | `3,556/s` | `1/1` | `0` | `0` |
| `2w / COUNT 100` | 10,000 | `1.980s` | `2.730s` | `5,051/s` | `2/2` | `0` | `0` |
| `1w / COUNT 250` | 10,000 | `1.615s` | `2.475s` | `6,192/s` | `1/1` | `0` | `0` |
| `2w / COUNT 250` | 10,000 | `1.670s` | `2.272s` | `5,988/s` | `2/2` | `0` | `0` |

### Key Findings & Architectural Trade-offs
1. **Batching beats worker count on a single hot SKU:** Increasing `BATCH_SIZE` from `10` to `250` boosted single-worker throughput by **~7.2x** (~861/s → 6,192/s) by amortizing Valkey round-trips, `BEGIN`/`COMMIT`, and WAL `fsync` overhead.
2. **Why 2 workers helped at `COUNT 100` (+42%):** At 100 smaller batches, each worker spends enough time outside Postgres (`XREADGROUP`, JS parsing, `XACK`, `XAUTOCLAIM`) that a second worker overlaps its DB transaction during those gaps (`3,556/s` → `5,051/s`).
3. **Hot-row serialization ceiling at `COUNT 250` (0% gain):** At 40 larger batches, one worker saturates the single `cup` row's `SELECT ... FOR UPDATE` lock almost continuously. Adding a second worker yields no speedup (`1.615s` vs. `1.670s`) due to lock-wait serialization.
4. **Why not shard inventory rows yet:** Scaling a single hot SKU past ~6,200/s requires sharded/striped inventory buckets (`item_inventory(item, bucket_id, quantity)`). Since the Express API currently ingests at ~333 req/s (nearly 18x slower than one `COUNT 250` worker), sharding adds bucket-exhaustion complexity without solving an active bottleneck. Multiple workers remain valuable for **high availability** and **multi-SKU parallelism**.
5. **Fault tolerance verified:** Confirmed 100% consistency on 1,000-order `autocannon` runs (`202`s → Postgres rows, `XPENDING = 0`), poison-pill isolation to `orders:dlq`, and clean 1s transient backoff when Postgres is stopped.