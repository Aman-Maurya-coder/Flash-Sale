import autocannon from "autocannon";
import crypto from "node:crypto";

let userCounter = 1;

const instance = autocannon(
  {
    url: "http://localhost:3000",
    connections: 100,
    amount: 1000,
    requests: [
      {
        method: "POST",
        path: "/purchase",
        headers: {
          "content-type": "application/json",
        },
        setupRequest: (req) => {
          req.headers["idempotency-key"] = crypto.randomUUID();
          req.body = JSON.stringify({
            user: userCounter++,
            item: "cup",
          });
          return req;
        },
      },
    ],
  },
  (err, result) => {
    if (err) console.error(err);
    console.log("Status codes:", result.statusCodeStats);
  }
);

autocannon.track(instance, { renderProgressBar: true });