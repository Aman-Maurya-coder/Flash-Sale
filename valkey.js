import { Redis } from "ioredis";

const valkey = new Redis();

valkey.on("connect", () => {
    console.log("Redis connected at port 6379");
})

valkey.on("error", (error) => {
    console.error(error)
})

const DECREMENT_STOCK_LUA = `local stock = tonumber(redis.call("GET", KEYS[1]))
if not stock then return -1 end
if stock <= 0 then return 0 end
redis.call("DECR", KEYS[1])
return 1
`

const RESERVE_AND_QUEUE_ORDER_LUA = `local idempotency_key = redis.call("GET", KEYS[2])
if idempotency_key then return -2 end
local stock = tonumber(redis.call("GET", KEYS[1]))
if not stock then return -1 end
if stock <= 0 then return 0 end
redis.call("DECR", KEYS[1])
redis.call("XADD", KEYS[3], "*", "user_id", ARGV[1], "item_id", ARGV[2], "idempotency_key", ARGV[3])
redis.call("SET", KEYS[2], "1", "EX", ARGV[4])
return 1`

export {valkey, DECREMENT_STOCK_LUA, RESERVE_AND_QUEUE_ORDER_LUA};
