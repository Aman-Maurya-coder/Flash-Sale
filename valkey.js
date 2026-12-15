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

export {valkey, DECREMENT_STOCK_LUA};
