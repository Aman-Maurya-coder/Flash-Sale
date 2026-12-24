import express from "express";
import { getPoolStats, pool } from "./db.js";
import { rateLimiter } from "./middleware/rateLimiter.js";
import {
    DECREMENT_STOCK_LUA,
    RESERVE_AND_QUEUE_ORDER_LUA,
    valkey,
    IDEMPOTENCY_KEY_TTL,
} from "./valkey.js";
import { STREAMS, CONSUMER_GROUPS, KEYS } from "./keys.js";
import { parseFields } from "./utils.js";

const PORT = 3000;

const app = express();

app.use(express.json());
app.use(express.static("public"));

app.get("/", (req, res) => {
    res.send("hello from backend");
});

app.get("/health", async (req, res) => {
    try {
        const check = await pool.query("SELECT 1");
        res.send(check.rows);
    } catch (error) {
        res.status(503).send("Db connection failed.");
        return;
    }
});

// app.post("/purchase", async (req, res) => {
app.post("/purchase", rateLimiter, async (req, res) => {
    // console.log(req.body, req.headers["idempotency-key"]);
    const idempotency_key = req.headers["idempotency-key"];
    if (!idempotency_key) {
        return res.status(400).send({ message: "Bad Request" });
    }
    const { user, item } = req.body;

    const stockKey = KEYS.stock(item);
    const idemKey = KEYS.idempotency(idempotency_key);
    const ordersKey = STREAMS.ORDERS;
    // valkey.eval(script, numberOfKeys, key1, key2, ..., arg1, arg2, ...)
    // const result = await valkey.eval(DECREMENT_STOCK_LUA, 1, stockKey);
    const result = await valkey.eval(
        RESERVE_AND_QUEUE_ORDER_LUA,
        3,
        stockKey,
        idemKey,
        ordersKey,
        user,
        item,
        idempotency_key,
        IDEMPOTENCY_KEY_TTL,
    );
    // console.log(result);
    if (result === -2) {
        return res.status(200).send({ message: "Purchase successful" });
    }
    if (result === -1) {
        return res.status(404).send({ message: "Item not found" });
    }
    if (result === 0) {
        return res.status(409).send({ message: "Out of Stock" });
    }

    return res.status(202).send({ message: "Order accepted and queued" });
});

app.get("/orders/:idempotency_key", async (req, res) => {
    const idempotency_key = req.params.idempotency_key;

    const cache_status = await valkey.get(KEYS.idempotency(idempotency_key));
    if (cache_status === "PENDING") {
        return res.status(200).send({ message: "Pending" });
    }

    if (cache_status?.startsWith("FAILED")) {
        return res
            .status(200)
            .send({
                message: `Failed: ${cache_status.slice("FAILED:".length)}`,
            });
    }

    const db_status = await pool.query(
        "SELECT id, status, created_at from orders where idempotency_key=$1",
        [idempotency_key],
    );

    if (db_status.rowCount === 0) {
        return res.status(404).send({ message: "Item not found" });
    }

    return res.status(200).send({ message: db_status.rows[0] });
});

app.get("/metrics", async (req, res) => {
    try {
        const pool_metrics = getPoolStats();
        const stream_metrics = await Promise.all([
            valkey.xlen(STREAMS.ORDERS),
            valkey.xlen(STREAMS.DLQ),
            valkey.xinfo("GROUPS", STREAMS.ORDERS).catch(() => []),
            valkey
                .xinfo(
                    "CONSUMERS",
                    STREAMS.ORDERS,
                    CONSUMER_GROUPS.ORDER_WORKERS,
                )
                .catch(() => []),
        ]);
        const [stream_length, dlq_length, groups_info, workers_info] =
            stream_metrics;
        let order_worker_data = {};

        for (let i = 0; i < groups_info.length; i++) {
            if (groups_info[i][1] === CONSUMER_GROUPS.ORDER_WORKERS)
                order_worker_data = parseFields(groups_info[i]);
        }

        const workers_data = workers_info.map(parseFields);

        return res.status(200).send({
            message: {
                timestamp: new Date().toISOString(),
                postgres: pool_metrics,
                valkey: {
                    stream_length,
                    dlq_length,
                    consumer_group: {
                        name: CONSUMER_GROUPS.ORDER_WORKERS,
                        consumers: order_worker_data["consumers"] ?? 0,
                        pending: order_worker_data["pending"] ?? 0,
                        lag: order_worker_data["lag"] ?? 0,
                    },
                    workers: workers_data,
                },
            },
        });
    } catch (err) {
        console.error(err);
        return res.status(500).send({ message: "something went wrong" });
    }
});

let isBursting = false;

app.post("/dev/burst", async (req, res) => {
    if (isBursting) {
        return res.status(409).json({ message: "Burst already in progress" });
    }

    const count = Math.min(Number(req.body?.count) || 25000, 50000);
    const item = req.body?.item || "cup";
    isBursting = true;

    try {
        const CHUNK = 2500;
        const batchTag = Date.now();

        for (let i = 0; i < count; i += CHUNK) {
            const pipeline = valkey.pipeline();
            const end = Math.min(i + CHUNK, count);

            for (let j = i; j < end; j++) {
                const userId = (j % 1000) + 1;
                const idemKey = `burst-${batchTag}-${j}`;
                pipeline.xadd(
                    STREAMS.ORDERS,
                    "*",
                    "user_id",
                    String(userId),
                    "item",
                    item,
                    "idempotency_key",
                    idemKey,
                );
            }
            await pipeline.exec();
        }

        return res.status(202).json({ queued: count, item });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    } finally {
        isBursting = false;
    }
});

app.listen(PORT, () => {
    console.log(`Server is listening on port ${PORT}`);
});
