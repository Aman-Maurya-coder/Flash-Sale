import express from "express"
import { Pool } from "pg";
import { rateLimiter } from "./middleware/rateLimiter.js"
import { DECREMENT_STOCK_LUA, RESERVE_AND_QUEUE_ORDER_LUA, valkey } from "./valkey.js";

const PORT = 3000;
const IDEMPOTENCY_KEY_TTL = 3600;

const app = express()
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2000,
});

pool.on("error", (err) => console.error(err));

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

app.post("/purchase", rateLimiter, async (req, res) => {
    const idempotency_key = req.headers["idempotency-key"];
    if(!idempotency_key){
        res.status(400).send({"message": "Bad Request"});
    }
    const {user, item} = req.body;

    const stockKey = `stock:${item}`;
    const idemKey = `idem:${idempotency_key}`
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
    console.log(result);
    if(result === -2){
        return res.status(200).send({"message": "Purchase successful"});
    }
    if(result === -1){
        return res.status(404).send({"message": "Item not found"});
    } 
    if (result === 0){
        return res.status(409).send({"message": "Out of Stock"});
    }
    let client;
    try {
        client = await pool.connect();
        await client.query("BEGIN");
        const idempotency_check = await client.query("SELECT * FROM orders where idempotency_key = $1", [idempotency_key]);
        if(idempotency_check.rowCount != 0){
            await client.query("ROLLBACK");
            await valkey.incr(stockKey);
            res.status(200).send({"message": "Purchase successful"});
            return;
        }
        const item_info = await client.query("SELECT id, quantity FROM items WHERE item = $1 FOR UPDATE", [item]);
        // console.log(item_info);
        if(item_info.rowCount == 0){
            await client.query("ROLLBACK");
            res.status(409).send({"message": "item not in list"});
            return 
        }
        if(item_info.rows[0].quantity <= 0){
            await client.query("ROLLBACK");
            res.status(409).send({"message":"No items left"});
            return 
        }
    
        const item_update = await client.query("UPDATE items SET quantity = quantity - 1 WHERE item = $1", [item]);
        const purchase = await client.query("INSERT INTO orders (user_id, item_id, status, idempotency_key) VALUES($1, $2, 'confirmed', $3)", [user, item_info.rows[0].id, idempotency_key])
        await client.query("COMMIT");
        res.status(201).send({"message":"Purchase succesful"});
    } catch (error) {
        if(client) await client.query("ROLLBACK");
        await valkey.incr(stockKey);
        if (error.code === "23505"){
            const order = await client.query("SELECT * FROM orders where idempotency_key = $1", [idempotency_key]);
            if(order.rowCount != 0){
                res.status(200).send({"message": "Purchase successfull"});
                return;
            }
        }
        res.status(500).send({"message":"something went wrong"});
        console.error(error);
        return;
    } finally {
        if(client) client.release();
    }
})


app.listen(PORT, () => {
    console.log(`Server is listening on port ${PORT}`);
})