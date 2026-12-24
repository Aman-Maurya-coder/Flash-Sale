export const STREAMS = {
    ORDERS: "orders:stream",
    DLQ: "orders:dlq",
};

export const CONSUMER_GROUPS = {
    ORDER_WORKERS: "order-workers",
};

export const KEYS = {
    stock: (item) => `stock:${item}`,
    idempotency: (key) => `idempotency:${key}`,
    rateLimit: (ip, scope = "purchase") => `rate_limit:${scope}:${ip}`,
};