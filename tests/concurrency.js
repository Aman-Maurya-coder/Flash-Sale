import crypto from "crypto";

async function buyItem(userId){
    const url = "http://localhost:3000/purchase"
    const payload = {
        "user": userId,
        "item": "cup"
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

async function main(){
    const results = [];
    for(let i = 0; i < 10; i++){
        results.push(buyItem(1));
    }

    const statuses = await Promise.all(results);

    const counts = {};
    for (const status of statuses) {
        counts[status] = (counts[status] || 0) + 1;
    }
    console.log(counts);
}

console.log(main());