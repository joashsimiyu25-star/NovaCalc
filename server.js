require("dotenv").config();

const express = require("express");
const axios = require("axios");
const db = require("./database");

const app = express();

app.use(express.json());

const PORT = process.env.PORT || 3000;

// Generate Safaricom access token
async function getMpesaToken() {
    const key = process.env.MPESA_CONSUMER_KEY;
    const secret = process.env.MPESA_CONSUMER_SECRET;

    const credentials = Buffer
        .from(`${key}:${secret}`)
        .toString("base64");

    const response = await axios.get(
        "https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials",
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
        "https://sandbox.safaricom.co.ke/mpesa/stkpushquery/v1/query",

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
        const order = db.prepare(`
            INSERT INTO orders (phone, amount, status)
            VALUES (?, ?, 'PENDING')
        `).run(phone, 500);

        const response = await axios.post(
            "https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest",

            {
                BusinessShortCode: shortcode,
                Password: password,
                Timestamp: timestamp,

                TransactionType:
                    process.env.MPESA_TRANSACTION_TYPE,

                Amount: 500,
                PartyA: phone,
                PartyB: shortcode,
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

        db.prepare(`
            UPDATE orders
            SET checkoutRequestId = ?,
                merchantRequestId = ?
            WHERE id = ?
        `).run(
            data.CheckoutRequestID,
            data.MerchantRequestID,
            order.lastInsertRowid
        );

        res.json({
            success: true,
            message: "Payment request sent. Check your phone.",
            checkoutRequestId: data.CheckoutRequestID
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

// RECEIVE SAFARICOM PAYMENT CALLBACK
app.post("/api/mpesa/callback", (req, res) => {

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
            const order = db.prepare(`
                SELECT * FROM orders
                WHERE checkoutRequestId = ?
            `).get(checkoutId);

            if (!order || order.status === "PAID") {
                return;
            }

            // Customer cancelled or payment failed
            if (Number(callback.ResultCode) !== 0) {

                db.prepare(`
                    UPDATE orders
                    SET status = 'FAILED'
                    WHERE checkoutRequestId = ?
                    AND status != 'PAID'
                `).run(checkoutId);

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
                amount !== 500 ||
                phone !== order.phone
            ) {
                console.error("Payment details mismatch:", checkoutId);
                return;
            }

            // Independently query Safaricom
            const verification =
                await verifyStkPayment(checkoutId);

            if (Number(verification.ResultCode) === 0) {

                db.prepare(`
                    UPDATE orders
                    SET mpesaReceipt = ?,
                        status = 'PAID'
                    WHERE checkoutRequestId = ?
                    AND status != 'PAID'
                `).run(receipt, checkoutId);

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

app.listen(PORT, () => {
    console.log(`NovaCalc server running on port ${PORT}`);
});