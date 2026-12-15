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