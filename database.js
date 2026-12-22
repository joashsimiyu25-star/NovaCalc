const Database = require("better-sqlite3");

const db = new Database("novacalc.db");

db.pragma("journal_mode = WAL");

db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT NOT NULL,
        amount INTEGER NOT NULL,
        checkoutRequestId TEXT,
        merchantRequestId TEXT,
        mpesaReceipt TEXT,
        status TEXT DEFAULT 'PENDING',
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    );
`);

console.log("NovaCalc payment database initialized!");

module.exports = db;