import {valkey} from "../valkey.js";

const WINDOW_SECONDS = 10
const MAX_REQUESTS = 5


async function rateLimiter(req, res, next) {
    try {
        const identifier = req.body?.user || req.ip;
        const key = `rate_limit:purchase:${identifier}`;
        const count = await valkey.incr(key);
        if(count === 1)
            await valkey.expire(key, WINDOW_SECONDS);
    
        if(count > MAX_REQUESTS){
            // -1 for no expiry and -2 for no key
            const ttl = await valkey.ttl(key);
    
            if(ttl === -1){
                await valkey.expiry(key, WINDOW_SECONDS);
                res.set("Retry-After", String(WINDOW_SECONDS));
            } else{
                res.set("Retry-After", String(ttl));
            }
            return res.status(429).send({"message": "Too many requests"});
        }
    
        next();
    } catch (error) {
        console.error(error);
        next();
    }
}

export {rateLimiter};