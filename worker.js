import { purchase, quitDb } from "./db.js"
import {valkey} from "./valkey.js";

const STREAM_KEY = "orders:stream";
const CONSUMER_WORKER = `worker-${process.pid}`;
const CONSUMER_GROUP = "order-workers";
const MIN_IDLE_MS = 5000;
const MAX_RETRIES = 3;

try {
    await valkey.xgroup("CREATE", STREAM_KEY, CONSUMER_GROUP, "0", 'MKSTREAM');
} catch (err) {
    if(!err.message.includes("BUSYGROUP")){
        console.error(err);
        throw err;
    }
}

async function shutdown(){
    isRunning = false;
    console.log("Shutdown start");
}

process.on("SIGINT", shutdown)

process.on("SIGTERM", shutdown)

let pel_start_id = "0-0";

let isRunning = true;

while (isRunning){
    try {
        const order = await valkey.xreadgroup("GROUP", CONSUMER_GROUP, CONSUMER_WORKER, "COUNT", 10, "BLOCK", 5000, "STREAMS", STREAM_KEY, ">");
        if(order) {

            const [[, messages]] = order;
    
            for(const [messageId, fields] of messages){
                try {
                    const {user_id, item, idempotency_key } = parseFields(fields);
        
                    const purchased_order = await purchase(user_id, item, idempotency_key);
        
                    if(!["CREATED", "DUPLICATE"].includes(purchased_order.status)){
                        console.warn(purchased_order.status);
                    }
                    await valkey.xack(STREAM_KEY, CONSUMER_GROUP, messageId);
                } catch (error) {
                    console.log(error);
                }
            }
        }

        if(!isRunning){
            break;
        }
        
        const pel_orders = await valkey.xautoclaim(STREAM_KEY, CONSUMER_GROUP, CONSUMER_WORKER, MIN_IDLE_MS, pel_start_id, "COUNT", 10);
        pel_start_id = pel_orders[0];
        const pending_messages = pel_orders[1];
        
        for(const [message_id, fields] of pending_messages){
            const {user_id, item, idempotency_key} = parseFields(fields);
            let delivery_count = 0;
            try {
                const pending_message_info = await valkey.xpending(STREAM_KEY, CONSUMER_GROUP, message_id, message_id, 1);
                delivery_count = pending_message_info[0][3];
                if (delivery_count > MAX_RETRIES) {
                    await sendToDlq(message_id, user_id, item, idempotency_key, "max retries exceeded (worker crash)");
                    continue;
                }
                const pending_message_purchase_response = await purchase(user_id, item, idempotency_key);
                if(!["CREATED", "DUPLICATE"].includes(pending_message_purchase_response.status)){
                    console.warn(pending_message_purchase_response.status);
                }
                await valkey.xack(STREAM_KEY, CONSUMER_GROUP, message_id);
            } catch (err) {
                console.error(err);
                if (delivery_count >= MAX_RETRIES) {
                    const reason = err.message || err.code || err.errors?.[0]?.code || "unknown error";
                    await sendToDlq(message_id, user_id, item, idempotency_key, reason);
                }
            }
        }

    } catch (err) {
        console.error(err);
    }
}

// calling valkey.quit(), quitDb(), and process.exit(0) inside shutdown() pulls the plug immediately—while the while loop is still halfway through a purchase() or xack()
// Calling them after while loop ensure the completion of while loop after isRunning becomes false;
await valkey.quit();
await quitDb();
process.exit(0);


function parseFields(fields) {
    const data = {};
    for (let i = 0; i < fields.length; i += 2) {
        data[fields[i]] = fields[i + 1];
    }
    return data;
}

async function sendToDlq(original_id, user_id, item, idempotency_key, reason) {
    await valkey.xadd(
        "orders:dlq", "*",
        "user_id", user_id,
        "item", item,
        "idempotency_key", idempotency_key,
        "original_id", original_id,
        "failed_at", new Date().toISOString(),
        "failed_by", CONSUMER_WORKER,
        "reason", reason
    );
    await valkey.xack(STREAM_KEY, CONSUMER_GROUP, original_id);
}
