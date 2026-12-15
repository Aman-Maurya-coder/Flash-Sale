import { Redis } from "ioredis";

const valkey = new Redis();

valkey.on("connect", () => {
    console.log("Redis connected at port 6379");
})

valkey.on("error", (error) => {
    console.error(error)
})


export {valkey};
