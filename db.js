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


async function purchaseBatch(orders) {
    if (!orders || orders.length === 0) {
        return { insertedCount: 0 };
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        // 1. Lock all involved item rows in deterministic order (ORDER BY id)
        //    so concurrent workers processing overlapping items never deadlock.
        const uniqueItemNames = [...new Set(orders.map((o) => o.item))];
        const itemsRes = await client.query(
            `SELECT id, item, quantity
            FROM items
            WHERE item = ANY($1::text[])
            ORDER BY id ASC
            FOR UPDATE`,
            [uniqueItemNames]
        );

        const itemMap = new Map(itemsRes.rows.map((row) => [row.item, row]));

        // If any item in the batch doesn't exist, abort so worker falls back sequentially
        for (const item of uniqueItemNames) {
            if (!itemMap.has(item)) {
                const err = new Error(`Invalid item: ${item}`);
                err.code = "INVALID_ITEM";
                throw err;
            }
        }

        // 2. Build parallel arrays for UNNEST bulk insert
        const userIds = [];
        const itemIds = [];
        const keys = [];
        const statuses = [];

        for (const o of orders) {
            userIds.push(Number(o.user_id));
            itemIds.push(itemMap.get(o.item).id);
            keys.push(o.idempotency_key);
            statuses.push("confirmed");
        }

        // 3. Bulk insert, silently skipping duplicate idempotency keys
        const insertRes = await client.query(
            `INSERT INTO orders (user_id, item_id, idempotency_key, status)
            SELECT *
            FROM UNNEST($1::int[], $2::int[], $3::text[], $4::text[])
            ON CONFLICT (idempotency_key) DO NOTHING
            RETURNING item_id`,
            [userIds, itemIds, keys, statuses]
        );

        // 4. Count how many NEW orders were actually inserted per item_id
        const deductByItemId = new Map();
        for (const row of insertRes.rows) {
            deductByItemId.set(row.item_id, (deductByItemId.get(row.item_id) || 0) + 1);
        }

        // 5. Decrement stock for each affected item
        //    (Relies on your CHECK (quantity >= 0) constraint to throw 23514 if oversold)
        if (deductByItemId.size > 0) {
            const updateItemIds = [...deductByItemId.keys()];
            const updateCounts = [...deductByItemId.values()];

            await client.query(
                `UPDATE items AS i
                SET quantity = i.quantity - u.qty
                FROM UNNEST($1::int[], $2::int[]) AS u(id, qty)
                WHERE i.id = u.id`,
                [updateItemIds, updateCounts]
            );
        }

        await client.query("COMMIT");
        return { insertedCount: insertRes.rowCount };
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }
}

function getPoolStats(){
    return {
        total_connections: pool.totalCount,
        idle_connections: pool.idleCount,
        waiting_requests: pool.waitingCount
    };
}

async function quitDb(){
    await pool.end();
}


export {pool, purchase, purchaseBatch, getPoolStats, quitDb};