const { Pool } = require("pg");

const db = new Pool({
    connectionString: process.env.DATABASE_URL
});

async function initializeDatabase() {

    await db.query(`
        CREATE TABLE IF NOT EXISTS orders (
            id SERIAL PRIMARY KEY,
            phone TEXT NOT NULL,
            amount INTEGER NOT NULL,
            "checkoutRequestId" TEXT,
            "merchantRequestId" TEXT,
            "mpesaReceipt" TEXT,
            status TEXT DEFAULT 'PENDING',
            "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
    `);

    console.log("NovaCalc PostgreSQL database initialized!");
}

module.exports = {
    db,
    initializeDatabase
};