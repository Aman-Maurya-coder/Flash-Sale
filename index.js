import express from "express"
import { Pool } from "pg";

const PORT = 3000;

const app = express()
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
});

pool.on("error", (err) => console.error(err));

app.use(express.json());

app.get("/", (req, res) => {
    res.send("hello from backend");
})

app.get("/health", async (req, res) => {
    try {
        const check = await pool.query("SELECT 1");
        res.send(check.rows);
    } catch (error) {
        res.status(503).send("Db connection failed.");
        return;
    }
})


app.listen(PORT, () => {
    console.log(`Server is listening on port ${PORT}`);
})