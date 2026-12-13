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

app.post("/purchase", async (req, res) => {
    try {
        
        const {user, item} = req.body; 
    
        const item_info = await pool.query("SELECT id, quantity FROM items WHERE item = $1", [item]);
        // console.log(item_info);
        if(item_info.rowCount == 0){
            res.status(409).send({"message": "item not in list"});
            return 
        }
        if(item_info.rows[0].quantity <= 0){
            res.status(409).send({"message":"No items left"});
            return 
        }
    
        const item_update = await pool.query("UPDATE items SET quantity = quantity - 1 WHERE item = $1", [item]);
        if(!item_update){
            res.status(409).send({"message":"something went wrong"});
            const purchase = await pool.query("INSERT INTO orders(user_id, status) VALUES($1, 'failed')", [user])
            return;
        }
        const purchase = await pool.query("INSERT INTO orders (user_id, item_id, status) VALUES($1, $2, 'confirmed')", [user, item_info.rows[0].id])
        res.status(201).send({"message":"Purchase succesful"});
    } catch (error) {
        res.status(501).send({"message":"something went wrong"});
        console.error(error);
        return;
    }
})


app.listen(PORT, () => {
    console.log(`Server is listening on port ${PORT}`);
})