import express from "express"
import { Pool } from "pg";
import { rateLimiter } from "./middleware/rateLimiter.js"

const PORT = 3000;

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
    const client = await pool.connect();
    const {user, item} = req.body;
    try {
        await client.query("BEGIN");
        const idempotency_check = await client.query("SELECT * FROM orders where idempotency_key = $1", [idempotency_key]);
        if(idempotency_check.rowCount != 0){
            await client.query("ROLLBACK");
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
        await client.query("ROLLBACK");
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
        client.release();
    }
})


app.listen(PORT, () => {
    console.log(`Server is listening on port ${PORT}`);
})