require("dotenv").config();

const express = require("express");
const path = require("path");
const axios = require("axios");
const cors = require("cors");
const crypto = require("crypto");
const { db, initializeDatabase } = require("./database");

const app = express();

app.use(cors());

app.use(express.json());

// SERVE NOVACALC WEBSITE FILES
app.use(express.static(path.join(__dirname, "public")));

// OPEN CALCULATOR AS THE HOME PAGE
app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "calculator.html"));
});

const PORT = process.env.PORT || 3000;

function generateLicenseKey() {
    return "NOVA-" + crypto.randomBytes(16)
        .toString("hex")
        .toUpperCase();
}

// Generate Safaricom access token
async function getMpesaToken() {
    const key = process.env.MPESA_CONSUMER_KEY;
    const secret = process.env.MPESA_CONSUMER_SECRET;

    const credentials = Buffer
        .from(`${key}:${secret}`)
        .toString("base64");

    const response = await axios.get(
        "https://api.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials",
        {
            headers: {
                Authorization: `Basic ${credentials}`
            }
        }
    );

    return response.data.access_token;
}

// Format Kenyan phone numbers
function formatPhone(phone) {
    phone = String(phone).replace(/\s+/g, "");

    if (phone.startsWith("+254")) {
        phone = phone.substring(1);
    }

    if (phone.startsWith("0")) {
        phone = "254" + phone.substring(1);
    }

    if (/^254[17]\d{8}$/.test(phone)) {
        return phone;
    }

    return null;
}

// Generate M-Pesa timestamp
function getTimestamp() {
    const now = new Date();

    return now.getFullYear().toString() +
        String(now.getMonth() + 1).padStart(2, "0") +
        String(now.getDate()).padStart(2, "0") +
        String(now.getHours()).padStart(2, "0") +
        String(now.getMinutes()).padStart(2, "0") +
        String(now.getSeconds()).padStart(2, "0");
}

// VERIFY PAYMENT DIRECTLY WITH SAFARICOM
async function verifyStkPayment(checkoutRequestId) {

    const token = await getMpesaToken();

    const shortcode = process.env.MPESA_SHORTCODE;
    const passkey = process.env.MPESA_PASSKEY;
    const timestamp = getTimestamp();

    const password = Buffer.from(
        shortcode + passkey + timestamp
    ).toString("base64");

    const response = await axios.post(
        "https://api.safaricom.co.ke/mpesa/stkpushquery/v1/query",

        {
            BusinessShortCode: shortcode,
            Password: password,
            Timestamp: timestamp,
            CheckoutRequestID: checkoutRequestId
        },

        {
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json"
            }
        }
    );

    return response.data;
}

// Test server
app.get("/api/health", (req, res) => {
    res.json({
        status: "online",
        app: "NovaCalc"
    });
});

// Test Daraja connection
app.get("/api/test-daraja", async (req, res) => {
    try {
        await getMpesaToken();

        res.json({
            success: true,
            message: "NovaCalc successfully connected to Safaricom Daraja Sandbox."
        });

    } catch (error) {
        console.error(
            "Daraja error:",
            error.response?.data || error.message
        );

        res.status(500).json({
            success: false,
            message: "Could not connect to Daraja. Check your credentials."
        });
    }
});

// NOVACALC: INITIATE KSH 500 PAYMENT
app.post("/api/mpesa/pay", async (req, res) => {

    try {
        const phone = formatPhone(req.body.phone);

        if (!phone) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid Kenyan phone number."
            });
        }

        const token = await getMpesaToken();

        const shortcode = process.env.MPESA_SHORTCODE;
        const passkey = process.env.MPESA_PASSKEY;
        const timestamp = getTimestamp();

        const password = Buffer.from(
            shortcode + passkey + timestamp
        ).toString("base64");

        // Save the order before requesting payment
        const deliveryToken = crypto.randomBytes(32).toString("hex");

const orderResult = await db.query(`
    INSERT INTO orders (
        phone,
        amount,
        status,
        "deliveryToken"
    )
    VALUES ($1, $2, 'PENDING', $3)
    RETURNING id
`, [phone, 500, deliveryToken]);

const orderId = orderResult.rows[0].id;

        const response = await axios.post(
            "https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest",

            {
                BusinessShortCode: shortcode,
                Password: password,
                Timestamp: timestamp,

                TransactionType:
                    process.env.MPESA_TRANSACTION_TYPE,

                Amount: 500,
                PartyA: phone,
PartyB: process.env.MPESA_TILL_NUMBER,
PhoneNumber: phone,
                CallBackURL:
                    process.env.MPESA_CALLBACK_URL,

                AccountReference: "NovaCalc",
                TransactionDesc: "NovaCalc Purchase"
            },

            {
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json"
                }
            }
        );

        const data = response.data;

        if (data.ResponseCode !== "0") {
            throw new Error(
                data.ResponseDescription || "Payment request failed"
            );
        }

        await db.query(`
    UPDATE orders
    SET "checkoutRequestId" = $1,
        "merchantRequestId" = $2
    WHERE id = $3
`, [
    data.CheckoutRequestID,
    data.MerchantRequestID,
    orderId
]);

res.json({
    success: true,
    message: "Payment request sent. Check your phone.",
    checkoutRequestId: data.CheckoutRequestID,
    deliveryToken: deliveryToken
});

    } catch (error) {

        console.error(
            "STK Push Error:",
            error.response?.data || error.message
        );

        res.status(500).json({
            success: false,
            message: "Unable to initiate payment. Please try again."
        });
    }
});


// SECURE PAYMENT STATUS AND LICENCE DELIVERY
app.get("/api/mpesa/status/:checkoutRequestId", async (req, res) => {

    try {
        const checkoutId = req.params.checkoutRequestId;
        const deliveryToken = req.get("x-delivery-token");

        if (!deliveryToken) {
            return res.status(401).json({
                success: false,
                message: "Order verification required."
            });
        }

        const result = await db.query(`
            SELECT
                orders.status,
                licenses."licenseKey"
            FROM orders
            LEFT JOIN licenses
            ON orders.id = licenses."orderId"
            WHERE orders."checkoutRequestId" = $1
            AND orders."deliveryToken" = $2
        `, [checkoutId, deliveryToken]);

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Payment record not found."
            });
        }

        const order = result.rows[0];

        res.json({
            success: true,
            status: order.status,
            licenseKey: order.status === "PAID"
                ? order.licenseKey
                : null
        });

    } catch (error) {

        console.error("Payment status error:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to check payment status."
        });
    }
});

// ACTIVATE NOVACALC LICENCE ON ONE DEVICE
app.post("/api/license/activate", async (req, res) => {

    try {
        const licenseKey = String(req.body.licenseKey || "")
            .trim()
            .toUpperCase();

        const deviceId = String(req.body.deviceId || "").trim();

        if (
    !licenseKey ||
    !deviceId ||
    deviceId.length < 20 ||
    deviceId.length > 100
) {
            return res.status(400).json({
                success: false,
                message: "Licence key and device ID are required."
            });
        }

        const result = await db.query(`
            UPDATE licenses
            SET status = 'ACTIVE',
                "deviceId" = $2,
                "activatedAt" = COALESCE("activatedAt", CURRENT_TIMESTAMP)
            FROM orders
            WHERE licenses."orderId" = orders.id
            AND licenses."licenseKey" = $1
            AND orders.status = 'PAID'
            AND (
                licenses.status = 'UNACTIVATED'
                OR (
                    licenses.status = 'ACTIVE'
                    AND licenses."deviceId" = $2
                )
            )
            RETURNING licenses."licenseKey"
        `, [licenseKey, deviceId]);

        if (result.rows.length === 0) {
            return res.status(403).json({
                success: false,
                message: "Invalid licence key or this licence is already activated on another device."
            });
        }

        res.json({
            success: true,
            message: "NovaCalc activated successfully!"
        });

    } catch (error) {
        console.error("Licence activation error:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to activate licence."
        });
    }
});

// VERIFY NOVACALC LICENCE
app.post("/api/license/verify", async (req, res) => {

    try {
        const licenseKey = String(req.body.licenseKey || "")
            .trim()
            .toUpperCase();

        const deviceId = String(req.body.deviceId || "").trim();

        if (
    !licenseKey ||
    !deviceId ||
    deviceId.length < 20 ||
    deviceId.length > 100
) {
            return res.status(400).json({
                success: false,
                message: "Licence key and device ID are required."
            });
        }

        const result = await db.query(`
            SELECT licenses.id
            FROM licenses
            JOIN orders
            ON licenses."orderId" = orders.id
            WHERE licenses."licenseKey" = $1
            AND licenses."deviceId" = $2
            AND licenses.status = 'ACTIVE'
            AND orders.status = 'PAID'
        `, [licenseKey, deviceId]);

        if (result.rows.length === 0) {
            return res.status(403).json({
                success: false,
                message: "Licence verification failed."
            });
        }

        res.json({
            success: true,
            message: "Licence verified."
        });

    } catch (error) {

        console.error("Licence verification error:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to verify licence."
        });
    }
});

// RECEIVE SAFARICOM PAYMENT CALLBACK
app.post("/api/mpesa/callback", (req, res) => {
    console.log("MPESA CALLBACK RECEIVED:", JSON.stringify(req.body));

    const callback = req.body?.Body?.stkCallback;

    if (!callback || !callback.CheckoutRequestID) {
        return res.status(400).json({
            ResultCode: 1,
            ResultDesc: "Invalid callback"
        });
    }

    const checkoutId = callback.CheckoutRequestID;

    // Acknowledge Safaricom immediately
    res.json({
        ResultCode: 0,
        ResultDesc: "Callback received"
    });

    // Process payment after acknowledging callback
    (async () => {

        try {
            const orderResult = await db.query(`
    SELECT * FROM orders
    WHERE "checkoutRequestId" = $1
`, [checkoutId]);

const order = orderResult.rows[0];

            if (!order || order.status === "PAID") {
                return;
            }

            // Customer cancelled or payment failed
            if (Number(callback.ResultCode) !== 0) {

                await db.query(`
    UPDATE orders
    SET status = 'FAILED'
    WHERE "checkoutRequestId" = $1
    AND status != 'PAID'
`, [checkoutId]);

                console.log("Payment failed:", checkoutId);
                return;
            }

            const items =
                callback.CallbackMetadata?.Item || [];

            const getItem = name =>
                items.find(item => item.Name === name)?.Value;

            const receipt = getItem("MpesaReceiptNumber");
            const amount = Number(getItem("Amount"));
            const phone = String(getItem("PhoneNumber") || "");

            if (
    !receipt ||
    amount !== Number(order.amount) ||
    phone !== order.phone
) {
                console.error("Payment details mismatch:", checkoutId);
                return;
            }

            // Independently query Safaricom
            const verification =
                await verifyStkPayment(checkoutId);

            if (Number(verification.ResultCode) === 0) {

                const licenseKey = generateLicenseKey();

await db.query(`
    INSERT INTO licenses (
        "orderId",
        "licenseKey",
        phone
    )
    VALUES ($1, $2, $3)
    ON CONFLICT ("orderId") DO NOTHING
`, [
    order.id,
    licenseKey,
    order.phone
]);

                await db.query(`
    UPDATE orders
    SET "mpesaReceipt" = $1,
        status = 'PAID'
    WHERE "checkoutRequestId" = $2
    AND status != 'PAID'
`, [receipt, checkoutId]);

                console.log("VERIFIED PAYMENT:", receipt);

            } else {
                console.log(
                    "Payment still awaiting confirmation:",
                    checkoutId,
                    verification.ResultDesc
                );
            }

        } catch (error) {

            console.error(
                "Payment verification error:",
                error.response?.data || error.message
            );

        }

    })();

});

initializeDatabase()
    .then(() => {
        app.listen(PORT, () => {
            console.log(`NovaCalc server running on port ${PORT}`);
        });
    })
    .catch(error => {
        console.error("Database initialization failed:", error);
        process.exit(1);
    });