import crypto from "crypto";

async function buyItem(){
    const url = "http://localhost:3000/purchase"
    const payload = {
        "user": 1,
        "item": "cup2"
    }
    const idempotencyKey = crypto.randomUUID();
    try {
        const response = await fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "idempotency-key": idempotencyKey
            },
            body: JSON.stringify(payload)
        })

        const data = await response.json()
        console.log(data);
        return response.status;
    } catch (error) {
        console.error(error);
    }
}


buyItem();
