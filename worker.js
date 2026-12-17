import { purchase } from "./db.js"
import {valkey} from "./valkey.js";

const STREAM_KEY = "orders:stream"
const CONSUMER_WORKER = "worker-1"

try {
    await valkey.xgroup("CREATE", STREAM_KEY, "order_workers", "0", 'MKSTREAM');
} catch (err) {
    if(!err.message.includes("BUSYGROUP")){
        console.error(err);
        throw err;
    }
}

while (true){
    try {
        const order = await valkey.xreadgroup("GROUP", "order_workers", CONSUMER_WORKER, "COUNT", 10, "BLOCK", 5000, "STREAMS", STREAM_KEY, ">");
        if(!order) continue;
        // console.log(JSON.stringify(order, null, 2));
        const [[, messages]] = order;

        for(const [messageId, fields] of messages){
            try {
                const {user_id, item, idempotency_key } = parseFields(fields);
    
                const purchased_order = await purchase(user_id, item, idempotency_key);
    
                if(!["CREATED", "DUPLICATE"].includes(purchased_order.status)){
                    console.warn(purchased_order.status);
                } 
                // else{
                //     console.log("Purchase successful for one order");
                // }
                await valkey.xack(STREAM_KEY, "order_workers", messageId);
            } catch (error) {
                console.log(error);
            }
        }
    } catch (err) {
        console.error(err);
    }
}


function parseFields(fields) {
    const data = {};
    for (let i = 0; i < fields.length; i += 2) {
        data[fields[i]] = fields[i + 1];
    }
    return data;
}