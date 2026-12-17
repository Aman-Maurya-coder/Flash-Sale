import crypto from "crypto";

const TOTAL_REQUESTS = 1000;


async function buyItems(user){
    const url = "http://localhost:3000/purchase";
    const payload = {
        "user": user,
        "item": "cup"
    }
    const idempotent_key = crypto.randomUUID();
    const start = performance.now();
    try {
        const response = await fetch(url, {
            method: "POST",
            headers:{
                "Content-Type": "application/json",
                "idempotency-key": idempotent_key
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10000),
        })
        const end = performance.now();
        const data = await response.json();
    
        // console.log(data);
        return {"status": response.status, "duration":end - start, "message": data.message };
    } catch (err) {
        // console.error(error);
        return { status: "ERR", duration: performance.now() - start, message: err.cause?.code || err.code || err.message, }
    }
}


async function main(){
    const requests = []
    for(let i = 0; i < TOTAL_REQUESTS; i++){
        requests.push(buyItems(i+1));
    }

    const totalTimeStart = performance.now();

    const results = await Promise.all(requests);
    results.sort()

    const total_wall_clock_time = performance.now() - totalTimeStart;
    const throughput = TOTAL_REQUESTS / (total_wall_clock_time / 1000);

    
    const durations = results.map(r => r.duration).sort((a, b) => a - b);
    
    const mid = Math.floor(durations.length / 2);
    const median_time = durations.length % 2 === 0
                        ? (durations[mid - 1] + durations[mid]) / 2
                        : durations[mid];

    const percentile = (sorted, p) => {
        const index = Math.ceil((p / 100) * sorted.length) - 1;
        return sorted[Math.max(0, index)];
    };

    const p50 = percentile(durations, 50);

    const p95 = percentile(durations, 95);
    const p99 = percentile(durations, 99);
    const max_latency = durations[durations.length - 1];

    const statuses = {}

    for(let a of results){
        const key = `${a.status}: ${a.message}`;
        statuses[key] = (statuses[key] || 0) + 1;
    }

    console.log("Total wall clock time: ", total_wall_clock_time.toFixed(2))
    console.log("Throughput: ", throughput.toFixed(2))
    console.log("Median time: ", median_time.toFixed(2))
    console.log("p50 time: ", p50.toFixed(2))
    console.log("p95 time: ", p95.toFixed(2))
    console.log("p99 time: ", p99.toFixed(2))
    console.log("Max latency time: ", max_latency.toFixed(2))
    console.log("Status codes: ", statuses)
}

main()