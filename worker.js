import { purchase, purchaseBatch, quitDb } from "./db.js"
import { valkey, IDEMPOTENCY_KEY_TTL } from "./valkey.js";
import { STREAMS, CONSUMER_GROUPS, KEYS } from "./keys.js"
import { parseFields } from "./utils.js"

const STREAM_KEY = STREAMS.ORDERS;
const CONSUMER_WORKER = `worker-${process.pid}`;
const CONSUMER_GROUP = CONSUMER_GROUPS.ORDER_WORKERS;
const MIN_IDLE_MS = 5000;
const MAX_RETRIES = 3;
const BATCH_SIZE = Number(process.env.BATCH_SIZE) || 100;
const DATA_ERROR_CODES = [
    "23503",
    "23514", 
    "22P02", 
    "INVALID_ITEM"
]


let processedCount = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
    await valkey.xgroup("CREATE", STREAM_KEY, CONSUMER_GROUP, "0", 'MKSTREAM');
} catch (err) {
    if(!err.message.includes("BUSYGROUP")){
        console.error(err);
        throw err;
    }
}

let isRunning = true;

async function shutdown(){
    isRunning = false;
    console.log("Shutdown start");
}

process.on("SIGINT", shutdown)

process.on("SIGTERM", shutdown)

let pel_start_id = "0-0";

while(isRunning){
    let messages;
    try {
        const orders = await valkey.xreadgroup("GROUP", CONSUMER_GROUP, CONSUMER_WORKER, "COUNT", BATCH_SIZE, "BLOCK", 5000, "STREAMS", STREAM_KEY, ">");
        if (orders) {
            [[ ,messages]] = orders;

            const messageIds = [];
            const parsedOrders = [];

            for (const [messageId, fields] of messages) {
                messageIds.push(messageId);
                parsedOrders.push(parseFields(fields));
            }

            await purchaseBatch(parsedOrders);
            
            
            const pipeline = valkey.pipeline();
            for(const order of parsedOrders){
                pipeline.set(KEYS.idempotency(order.idempotency_key), "CONFIRMED", "EX", IDEMPOTENCY_KEY_TTL);
            }
            const update_result = await pipeline.exec();
            const failed = update_result.find(([err]) => err);
            if(failed){
                throw failed[0];
            }
            
            await valkey.xack(STREAM_KEY, CONSUMER_GROUP, ...messageIds)
            processedCount += messages.length;
            console.log(`[${CONSUMER_WORKER}] batch=${messages.length} total=${processedCount}`);
        }
        
    } catch (err) {
        if(DATA_ERROR_CODES.includes(err.code)){
            await processSequentially(messages);
        } else {
            console.error(`[BATCH] Transient DB error: ${getErrorReason(err)}. Backing off 1s...`);
            await sleep(1000);
            continue;
        }
    }
        
    if(!isRunning){
        break;
    }

    const pel_orders = await valkey.xautoclaim(STREAM_KEY, CONSUMER_GROUP, CONSUMER_WORKER, MIN_IDLE_MS, pel_start_id, "COUNT", BATCH_SIZE);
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
                await updateIdempotencyKey(idempotency_key, `FAILED:${pending_message_purchase_response.status}`);
            } else{
                await updateIdempotencyKey(idempotency_key, "CONFIRMED");
            }
            
            await valkey.xack(STREAM_KEY, CONSUMER_GROUP, message_id);
        } catch (err) {
            const reason = getErrorReason(err);
            console.error(`[PEL] ${message_id} attempt ${delivery_count}/${MAX_RETRIES}: ${reason}`);
            if (DATA_ERROR_CODES.includes(err.code)) {
                const shouldRefund = err.code !== "INVALID_ITEM";
                await sendToDlq(message_id, user_id, item, idempotency_key, getErrorReason(err), shouldRefund);
            } else if (delivery_count >= MAX_RETRIES) {
                await sendToDlq(message_id, user_id, item, idempotency_key, reason, false);
            }
            // if (delivery_count >= MAX_RETRIES) {
            // }
        }
    }
}

// calling valkey.quit(), quitDb(), and process.exit(0) inside shutdown() pulls the plug immediately—while the while loop is still halfway through a purchase() or xack()
// Calling them after while loop ensure the completion of while loop after isRunning becomes false;
await valkey.xgroup("DELCONSUMER", STREAM_KEY, CONSUMER_GROUP, CONSUMER_WORKER);
await valkey.quit();
await quitDb();
console.log("Shutdown completed");
process.exit(0);

async function sendToDlq(original_id, user_id, item, idempotency_key, reason, refund = false) {
    await valkey.xadd(
        STREAMS.DLQ, "*",
        "user_id", user_id,
        "item", item,
        "idempotency_key", idempotency_key,
        "original_id", original_id,
        "failed_at", new Date().toISOString(),
        "failed_by", CONSUMER_WORKER,
        "reason", reason
    );
    if(refund){
        await valkey.incr(KEYS.stock(item));
    }
    await updateIdempotencyKey(idempotency_key, `FAILED:${reason}`);
    await valkey.xack(STREAM_KEY, CONSUMER_GROUP, original_id);
}


async function processSequentially(messages){
    try {
        for(const [messageId, fields] of messages){
            const {user_id, item, idempotency_key } = parseFields(fields);
            try {
                const purchased_order = await purchase(user_id, item, idempotency_key);
    
                if(!["CREATED", "DUPLICATE"].includes(purchased_order.status)){
                    console.warn(purchased_order.status);
                    await updateIdempotencyKey(idempotency_key, `FAILED:${purchased_order.status}`);
                } else{
                    await updateIdempotencyKey(idempotency_key, "CONFIRMED");
                }
                await valkey.xack(STREAM_KEY, CONSUMER_GROUP, messageId);
            } catch (error) {
                if(DATA_ERROR_CODES.includes(error.code)){
                    const shouldRefund = error.code !== "INVALID_ITEM";
                    await sendToDlq(messageId, user_id, item, idempotency_key, getErrorReason(error), shouldRefund);
                }
                console.log(`${messageId}: ${getErrorReason(error)}`);
            }
        }
    } catch (err) {
        console.error(err);
    }
}

function getErrorReason(err) {
    return err.message || err.code || err.errors?.[0]?.code || "unknown error";
}

async function updateIdempotencyKey(key, value) {
    await valkey.set(KEYS.idempotency(key), value, "EX", IDEMPOTENCY_KEY_TTL);
}