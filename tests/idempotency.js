import crypto from "crypto";

async function buyItem_with_idempotency(userId, idempotency_key){
    const url = "http://localhost:3000/purchase"
    const payload = {
        "user": userId,
        "item": "cup"
    }
    // const idempotencyKey = crypto.randomUUID();
    try {
        const response = await fetch(url, {
            method: "POST",
            body: JSON.stringify(payload),
            headers: {
                "Content-Type": "application/json",
                "idempotency-key": idempotency_key
            }
        })
        const data = await response.json();
        console.log(data);
        return response.status;
    } catch (error) {
        console.error(error);
    }
}


async function main(){
    const statuses = [];
    const idempotent_key = crypto.randomUUID();
    for(let i = 0; i < 5; i++){
        statuses.push(buyItem_with_idempotency(1, idempotent_key));
    }
    const results = await Promise.all(statuses);

    const responses = {}

    for (const result of results){
        responses[result] = responses[result] + 1 || 1;
    }

    console.log(responses);

}

main();
