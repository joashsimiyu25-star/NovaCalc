const { Pool } = require("pg");

const db = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    }
});

async function initializeDatabase() {
    await db.query(`
        CREATE TABLE IF NOT EXISTS orders (
            id SERIAL PRIMARY KEY,
            phone TEXT NOT NULL,
            amount INTEGER NOT NULL,
            "checkoutRequestId" TEXT,
            "merchantRequestId" TEXT,
            "deliveryToken" TEXT,
            "mpesaReceipt" TEXT,
            status TEXT DEFAULT 'PENDING',
            "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
    `);

    await db.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS "deliveryToken" TEXT;
`);

    await db.query(`
        CREATE TABLE IF NOT EXISTS licenses (
            id SERIAL PRIMARY KEY,
            "orderId" INTEGER UNIQUE REFERENCES orders(id),
            "licenseKey" TEXT UNIQUE NOT NULL,
            phone TEXT NOT NULL,
            status TEXT DEFAULT 'UNACTIVATED',
            "deviceId" TEXT,
            "activatedAt" TIMESTAMP,
            "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
    `);

    console.log("NovaCalc PostgreSQL database initialized!");
}

module.exports = {
    db,
    initializeDatabase
};