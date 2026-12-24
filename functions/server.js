
const express = require("express");
const cors = require("cors");
const Razorpay = require("razorpay");
const admin = require("firebase-admin");
const crypto = require("crypto");

const app = express();

app.use(cors({
  origin: [
    "https://nodbilling.web.app",
    "https://nodbilling.firebaseapp.com",
    "http://localhost:5000",
    "https://localhost",
    "capacitor://localhost"
  ],
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));

app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// Environment validation
if (
  !process.env.FIREBASE_SERVICE_ACCOUNT ||
  !process.env.RAZORPAY_KEY_ID ||
  !process.env.RAZORPAY_KEY_SECRET
) {
  throw new Error("Required environment variables are missing");
}

const serviceAccount = JSON.parse(
  process.env.FIREBASE_SERVICE_ACCOUNT
);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET
});

// Subscription plans
const plans = {
  monthly: { amount: 4900, days: 30 },
  quarterly: { amount: 9900, days: 90 },
  yearly: { amount: 99900, days: 365 }
};

// Firebase authentication
async function authenticate(req, res, next) {
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");

    if (!token) {
      return res.status(401).json({
        error: "Login required"
      });
    }

    req.user = await admin.auth().verifyIdToken(token);
    next();

  } catch (error) {
    return res.status(401).json({
      error: "Invalid authentication"
    });
  }
}

// Common payment verification and subscription activation
async function processPayment({
  uid,
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature
}) {
  if (
    !uid ||
    !razorpay_order_id ||
    !razorpay_payment_id ||
    !razorpay_signature
  ) {
    throw new Error("Payment details missing");
  }

  const pendingRef = db
    .collection("pendingOrders")
    .doc(razorpay_order_id);

  const pendingSnapshot = await pendingRef.get();

  if (!pendingSnapshot.exists) {
    throw new Error("Order not found");
  }

  const pending = pendingSnapshot.data();

  if (
    pending.uid !== uid ||
    pending.status !== "created"
  ) {
    throw new Error("Invalid or already processed order");
  }

  const plan = plans[pending.plan];

  if (!plan || pending.amount !== plan.amount) {
    throw new Error("Invalid plan amount");
  }

  // Verify Razorpay signature
  const expectedSignature = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest("hex");

  const received = Buffer.from(razorpay_signature);
  const expected = Buffer.from(expectedSignature);

  if (
    received.length !== expected.length ||
    !crypto.timingSafeEqual(received, expected)
  ) {
    throw new Error("Payment signature verification failed");
  }

  // Verify payment directly with Razorpay
  const payment = await razorpay.payments.fetch(
    razorpay_payment_id
  );

  if (
    payment.order_id !== razorpay_order_id ||
    payment.status !== "captured" ||
    payment.amount !== plan.amount ||
    payment.currency !== "INR"
  ) {
    throw new Error("Payment not captured or amount mismatch");
  }

  const now = admin.firestore.Timestamp.now();

  const subscriptionRef = db
    .collection("subscriptions")
    .doc(uid);

  const paymentRef = db
    .collection("processedPayments")
    .doc(razorpay_payment_id);

  await db.runTransaction(async (transaction) => {

    const freshPending = await transaction.get(pendingRef);
    const existingPayment = await transaction.get(paymentRef);
    const existingSubscription = await transaction.get(subscriptionRef);

    if (
      !freshPending.exists ||
      freshPending.data().uid !== uid ||
      freshPending.data().status !== "created" ||
      existingPayment.exists
    ) {
      throw new Error("Order already processed");
    }

    let startDate = now;

    if (existingSubscription.exists) {
      const existingData = existingSubscription.data();

      const previousExpiry =
        existingData.endDate || existingData.expiresAt;

      const oldEndDate = previousExpiry?.toDate
        ? previousExpiry.toDate()
        : previousExpiry
          ? new Date(previousExpiry)
          : null;

      if (oldEndDate && oldEndDate > now.toDate()) {
        startDate = admin.firestore.Timestamp.fromDate(
          oldEndDate
        );
      }
    }

    const endDate = admin.firestore.Timestamp.fromDate(
      new Date(
        startDate.toDate().getTime() +
        plan.days * 86400000
      )
    );

    // Activate subscription
    transaction.set(subscriptionRef, {
      uid,
      plan: pending.plan,
      status: "active",
      startDate,
      endDate,
      expiresAt: endDate,
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      updatedAt: now
    });

    // Record payment
    transaction.set(paymentRef, {
      uid,
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      amount: plan.amount,
      createdAt: now
    });

    // Mark order processed
    transaction.update(pendingRef, {
      status: "processed",
      paymentId: razorpay_payment_id,
      processedAt: now
    });
  });

  return true;
}

// Backend health check
app.get("/", (req, res) => {
  res.send("NodDesk Payment Backend Running");
});

// Create Razorpay order
app.post("/create-order", authenticate, async (req, res) => {
  try {
    const planId = req.body.plan;
    const plan = plans[planId];

    if (!plan) {
      return res.status(400).json({
        error: "Invalid plan"
      });
    }

    const order = await razorpay.orders.create({
      amount: plan.amount,
      currency: "INR",
      receipt: `sub_${req.user.uid}_${Date.now()}`
    });

    await db.collection("pendingOrders").doc(order.id).set({
      uid: req.user.uid,
      plan: planId,
      amount: plan.amount,
      status: "created",
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: process.env.RAZORPAY_KEY_ID
    });

  } catch (error) {
    console.error("Order creation failed:", error.message);

    res.status(500).json({
      error: "Unable to create payment order"
    });
  }
});

// Web payment verification
app.post("/verify-payment", authenticate, async (req, res) => {
  try {
    await processPayment({
      uid: req.user.uid,
      razorpay_order_id: req.body.razorpay_order_id,
      razorpay_payment_id: req.body.razorpay_payment_id,
      razorpay_signature: req.body.razorpay_signature
    });

    res.json({
      success: true,
      message: "Subscription activated"
    });

  } catch (error) {
    console.error("Payment verification failed:", error.message);

    res.status(400).json({
      error: "Payment verification failed"
    });
  }
});

// Android Razorpay Callback URL
app.post("/razorpay-callback", async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature
    } = req.body;

    const pendingSnapshot = await db
      .collection("pendingOrders")
      .doc(razorpay_order_id)
      .get();

    if (!pendingSnapshot.exists) {
      return res.status(400).send("Order not found");
    }

    const pending = pendingSnapshot.data();

    await processPayment({
      uid: pending.uid,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature
    });

    return res.redirect(
      303,
      "https://nodbilling.web.app/dashboard.html"
    );

  } catch (error) {
    console.error("Razorpay callback failed:", error.message);

    return res.status(400).send(
      "Payment verification failed. Please contact NodDesk support."
    );
  }
});

// Start server
app.listen(process.env.PORT || 3000, () => {
  console.log("NodDesk Payment Backend started");
});
