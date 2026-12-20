import { Pool } from "pg";

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2000,
});

pool.on("error", (err) => console.error(err));


async function purchase(user_id, item, idempotency_key){
    // console.log(user_id, item, idempotency_key);
    let client;
    try {
        client = await pool.connect();
        await client.query("BEGIN");
        const idempotency_check = await client.query("SELECT * FROM orders where idempotency_key = $1", [idempotency_key]);
        if(idempotency_check.rowCount != 0){
            await client.query("ROLLBACK");
            return { status: "DUPLICATE" };
        }
        const item_info = await client.query("SELECT id, quantity FROM items WHERE item = $1 FOR UPDATE", [item]);
        if(item_info.rowCount == 0){
            await client.query("ROLLBACK");
            return { status: "INVALID ITEM" };
        }
        if(item_info.rows[0].quantity <= 0){
            await client.query("ROLLBACK");
            return { status: "OUT OF STOCK" };
        }
    
        await client.query("UPDATE items SET quantity = quantity - 1 WHERE item = $1", [item]);
        await client.query("INSERT INTO orders (user_id, item_id, status, idempotency_key) VALUES($1, $2, 'confirmed', $3)", [user_id, item_info.rows[0].id, idempotency_key])
        await client.query("COMMIT");
        return { status: "CREATED" };
    } catch (error) {
        if(client) await client.query("ROLLBACK");
        if (error.code === "23505"){
            const order = await client.query("SELECT * FROM orders where idempotency_key = $1", [idempotency_key]);
            if(order.rowCount != 0){
                return { status: "CREATED" };
            }
        }
        console.error(error);
        throw error;
    } finally {
        if(client) client.release();
    }
}

async function quitDb(){
    await pool.end();
}


export {pool, purchase, quitDb};