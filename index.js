import express from "express"
import { pool } from "./db.js";
import { rateLimiter } from "./middleware/rateLimiter.js"
import { DECREMENT_STOCK_LUA, RESERVE_AND_QUEUE_ORDER_LUA, valkey, IDEMPOTENCY_KEY_TTL } from "./valkey.js";

const PORT = 3000;

const app = express();

app.use(express.json());

app.get("/", (req, res) => {
    res.send("hello from backend");
})

app.get("/health", async (req, res) => {
    try {
        const check = await pool.query("SELECT 1");
        res.send(check.rows);
    } catch (error) {
        res.status(503).send("Db connection failed.");
        return;
    }
})

// app.post("/purchase", rateLimiter, async (req, res) => {
app.post("/purchase", async (req, res) => {
    // console.log(req.body, req.headers["idempotency-key"]);
    const idempotency_key = req.headers["idempotency-key"];
    if(!idempotency_key){
        return res.status(400).send({"message": "Bad Request"});
    }
    const {user, item} = req.body;

    const stockKey = `stock:${item}`;
    const idemKey = `idempotency:${idempotency_key}`
    const ordersKey = `orders:stream`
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
        IDEMPOTENCY_KEY_TTL
    );
    // console.log(result);
    if(result === -2){
        return res.status(200).send({"message": "Purchase successful"});
    }
    if(result === -1){
        return res.status(404).send({"message": "Item not found"});
    } 
    if (result === 0){
        return res.status(409).send({"message": "Out of Stock"});
    }
    
    return res.status(202).send({"message": "Order accepted and queued"});
})

app.get("/orders/:idempotency_key", async (req, res) => {
    const idempotency_key = req.params.idempotency_key;

    const cache_status = await valkey.get(`idempotency:${idempotency_key}`);
    if(cache_status === "PENDING"){
        return res.status(200).send({"message": "Pending"});
    }

    if(cache_status?.startsWith("FAILED")){
        return res.status(200).send({"message": `Failed: ${cache_status.slice("FAILED:".length)}`});
    }

    const db_status = await pool.query("SELECT id, status, created_at from orders where idempotency_key=$1", [idempotency_key]);

    if(db_status.rowCount === 0){
        return res.status(404).send({"message": "Item not found"});
    }

    return res.status(200).send({"message": db_status.rows[0]});
})


app.listen(PORT, () => {
    console.log(`Server is listening on port ${PORT}`);
})