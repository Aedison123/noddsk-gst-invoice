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

app.use(express.json({ verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); } }));
app.use(express.urlencoded({ extended: false }));

if (
  !process.env.FIREBASE_SERVICE_ACCOUNT ||
  !process.env.RAZORPAY_KEY_ID ||
  !process.env.RAZORPAY_KEY_SECRET
) {
  throw new Error("Required environment variables are missing");
}

admin.initializeApp({
  credential: admin.credential.cert(
    JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
  )
});

const db = admin.firestore();
const Timestamp = admin.firestore.Timestamp;
const FieldValue = admin.firestore.FieldValue;

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET
});

// ORIGINAL SUBSCRIPTION QUOTAS
const plans = {
  monthly: {
    amount: 4900,
    days: 30,
    quota: 100
  },
  quarterly: {
    amount: 9900,
    days: 90,
    quota: 300
  },
  yearly: {
    amount: 199900,
    days: 365,
    quota: null
  }
};

const EXTRA_INVOICE_AMOUNT = 2900;

function invoiceDocumentId(uid, invoiceId) {
  return `${uid}_${invoiceId}`;
}

function toDate(value) {
  if (!value) return null;
  if (value.toDate) return value.toDate();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function makePeriod(planId, startDate) {
  const plan = plans[planId];
  const start = toDate(startDate);

  if (!plan || !start) {
    throw new Error("Invalid subscription period");
  }

  const end = new Date(start.getTime() + plan.days * 86400000);

  return {
    plan: planId,
    startDate: Timestamp.fromDate(start),
    endDate: Timestamp.fromDate(end),
    expiresAt: Timestamp.fromDate(end),
    quota: plan.quota,
    used: 0
  };
}

function getPeriods(subscription) {
  if (Array.isArray(subscription.periods)) {
    // Refresh old test quotas from the authoritative plan configuration.
    // Preserve dates and the number of invoices already used.
    return subscription.periods.map(period => {
      const plan = plans[period.plan];
      return {
        ...period,
        quota: plan ? plan.quota : period.quota,
        used: Number(period.used || 0)
      };
    });
  }

  // Backward compatibility with existing subscription documents.
  const start = toDate(subscription.startDate);
  const end = toDate(subscription.endDate || subscription.expiresAt);
  const plan = plans[subscription.plan];

  if (!start || !end || !plan) return [];

  return [{
    plan: subscription.plan,
    startDate: Timestamp.fromDate(start),
    endDate: Timestamp.fromDate(end),
    expiresAt: Timestamp.fromDate(end),
    quota: plan.quota,
    used: Number(subscription.invoiceUsed || 0)
  }];
}

function promotePeriods(subscription, now) {
  const periods = getPeriods(subscription);
  let current = periods[0] || null;
  let queued = periods.slice(1);

  while (queued.length) {
    const nextStart = toDate(queued[0].startDate);
    if (!nextStart || nextStart > now) break;
    current = queued.shift();
  }

  return { current, queued };
}

function subscriptionData(uid, current, queued, now) {
  if (!current) {
    return {
      uid,
      status: "inactive",
      periods: queued,
      queuedPeriods: queued,
      updatedAt: now
    };
  }

  return {
    uid,
    plan: current.plan,
    status: "active",
    startDate: current.startDate,
    endDate: current.endDate,
    expiresAt: current.endDate,
    quota: current.quota,
    invoiceUsed: current.used || 0,
    periods: [current, ...queued],
    queuedPeriods: queued,
    updatedAt: now
  };
}

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ")
      ? header.slice(7)
      : null;

    if (!token) {
      return res.status(401).json({ error: "Login required" });
    }

    req.user = await admin.auth().verifyIdToken(token);
    next();
  } catch (error) {
    return res.status(401).json({
      error: "Invalid authentication"
    });
  }
}

function verifySignature(orderId, paymentId, signature) {
  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

  const a = Buffer.from(String(signature || ""));
  const b = Buffer.from(expected);

  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function verifyCapturedPayment({
  orderId,
  paymentId,
  signature,
  expectedAmount
}) {
  if (!verifySignature(orderId, paymentId, signature)) {
    throw new Error("Payment signature verification failed");
  }

  const payment = await razorpay.payments.fetch(paymentId);

  if (
    payment.order_id !== orderId ||
    payment.status !== "captured" ||
    payment.amount !== expectedAmount ||
    payment.currency !== "INR"
  ) {
    throw new Error("Payment verification failed");
  }

  return payment;
}

async function processPayment({
  uid,
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature,
  expectedType = null
}) {
  if (!uid || !razorpay_order_id || !razorpay_payment_id) {
    throw new Error("Payment details missing");
  }

  const pendingRef = db.collection("pendingOrders")
    .doc(razorpay_order_id);

  const pendingSnapshot = await pendingRef.get();

  if (!pendingSnapshot.exists) {
    throw new Error("Order not found");
  }

  const pending = pendingSnapshot.data();

  if (pending.uid !== uid || pending.status !== "created") {
    throw new Error("Invalid or already processed order");
  }

  if (expectedType && pending.type !== expectedType) {
    throw new Error("Payment order type mismatch");
  }

  await verifyCapturedPayment({
    orderId: razorpay_order_id,
    paymentId: razorpay_payment_id,
    signature: razorpay_signature,
    expectedAmount: pending.amount
  });

  const now = Timestamp.now();
  const paymentRef = db.collection("processedPayments")
    .doc(razorpay_payment_id);
  const subscriptionRef = db.collection("subscriptions").doc(uid);

  await db.runTransaction(async transaction => {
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

    const orderData = freshPending.data();

    if (orderData.type === "invoice_unlock") {
      const invoiceRef = db.collection("invoices")
        .doc(invoiceDocumentId(uid, orderData.invoiceId));

      const invoiceSnapshot = await transaction.get(invoiceRef);

      if (!invoiceSnapshot.exists ||
          invoiceSnapshot.data().ownerUid !== uid) {
        throw new Error("Invoice not found");
      }

      transaction.update(invoiceRef, {
        unlocked: true,
        unlockPaymentId: razorpay_payment_id,
        unlockedAt: now
      });
    } else {
      const plan = plans[orderData.plan];

      if (!plan || orderData.amount !== plan.amount) {
        throw new Error("Invalid subscription plan");
      }

      const existing = existingSubscription.exists
        ? existingSubscription.data()
        : {};

      const normalized = promotePeriods(existing, now.toDate());
      const periods = [];

      if (normalized.current) {
        periods.push(normalized.current);
      }

      periods.push(...normalized.queued);

      const lastPeriod = periods[periods.length - 1];
      const lastEnd = lastPeriod
        ? toDate(lastPeriod.endDate)
        : null;

      const start = lastEnd && lastEnd > now.toDate()
        ? lastEnd
        : now.toDate();

      const newPeriod = makePeriod(orderData.plan, start);
      periods.push(newPeriod);

      const current = periods[0];
      const queued = periods.slice(1);

      transaction.set(
        subscriptionRef,
        subscriptionData(uid, current, queued, now),
        { merge: true }
      );
    }

    transaction.set(paymentRef, {
      uid,
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      amount: orderData.amount,
      type: orderData.type || "subscription",
      createdAt: now
    });

    transaction.update(pendingRef, {
      status: "processed",
      paymentId: razorpay_payment_id,
      processedAt: now
    });
  });

  return true;
}

app.get("/", (req, res) => {
  res.send("NodDesk Payment Backend Running");
});

// Create subscription order.
app.post("/create-order", authenticate, async (req, res) => {
  try {
    const planId = req.body.plan;
    const plan = plans[planId];

    if (!plan) {
      return res.status(400).json({ error: "Invalid plan" });
    }

    const order = await razorpay.orders.create({
      amount: plan.amount,
      currency: "INR",
      receipt: `sub_${req.user.uid}_${Date.now()}`
    });

    await db.collection("pendingOrders").doc(order.id).set({
      uid: req.user.uid,
      type: "subscription",
      plan: planId,
      amount: plan.amount,
      status: "created",
      createdAt: FieldValue.serverTimestamp()
    });

    res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: process.env.RAZORPAY_KEY_ID
    });
  } catch (error) {
    console.error("Order creation failed:", error.message);
    res.status(500).json({ error: "Unable to create payment order" });
  }
});

// Verify subscription payment.
app.post("/verify-payment", authenticate, async (req, res) => {
  try {
    await processPayment({
      uid: req.user.uid,
      razorpay_order_id: req.body.razorpay_order_id,
      razorpay_payment_id: req.body.razorpay_payment_id,
      razorpay_signature: req.body.razorpay_signature,
      expectedType: "subscription"
    });

    res.json({
      success: true,
      message: "Subscription payment verified"
    });
  } catch (error) {
    console.error("Payment verification failed:", error.message);
    res.status(400).json({ error: "Payment verification failed" });
  }
});

// One-time migration for invoices already saved on the user's device before quota enforcement.
// Existing invoice IDs are timestamp IDs generated by the previous app version.
// Limit: 150 records per account, once only. This endpoint does not increase subscription usage.
app.post("/migrate-legacy-invoices", authenticate, async (req, res) => {
  try {
    const uid = req.user.uid;
    const rawIds = Array.isArray(req.body.invoiceIds) ? req.body.invoiceIds : [];

    if (rawIds.length > 150) {
      return res.status(400).json({ error: "Maximum 150 legacy invoices can be migrated" });
    }

    const invoiceIds = [...new Set(rawIds.map(value => String(value)))];
    if (invoiceIds.some(id => !/^\d{10,16}$/.test(id))) {
      return res.status(400).json({ error: "Invalid legacy invoice ID" });
    }

    const migrationRef = db.collection("invoiceMigrations").doc(uid);
    const invoiceRefs = invoiceIds.map(id =>
      db.collection("invoices").doc(invoiceDocumentId(uid, id))
    );
    const now = Timestamp.now();

    const result = await db.runTransaction(async transaction => {
      const migrationSnapshot = await transaction.get(migrationRef);
      if (migrationSnapshot.exists && migrationSnapshot.data().completed === true) {
        throw new Error("Legacy invoice migration already completed");
      }

      const snapshots = [];
      for (const ref of invoiceRefs) snapshots.push(await transaction.get(ref));

      let migrated = 0;
      for (let i = 0; i < invoiceRefs.length; i++) {
        if (snapshots[i].exists) continue;
        transaction.create(invoiceRefs[i], {
          ownerUid: uid,
          invoiceId: invoiceIds[i],
          invoiceNo: "Legacy invoice",
          unlocked: true,
          included: false,
          legacy: true,
          createdAt: now
        });
        migrated++;
      }

      transaction.create(migrationRef, {
        uid,
        completed: true,
        migratedCount: migrated,
        completedAt: now
      });

      return { migrated, submitted: invoiceIds.length };
    });

    res.json({ success: true, ...result });
  } catch (error) {
    console.error("Legacy invoice migration failed:", error.message);
    res.status(400).json({ error: error.message });
  }
});

// Read server-side access status for one invoice.
app.post("/invoice-status", authenticate, async (req, res) => {
  try {
    const invoiceId = String(req.body.invoiceId || "");
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(invoiceId)) {
      return res.status(400).json({ error: "Invalid invoice ID" });
    }

    const snapshot = await db.collection("invoices")
      .doc(invoiceDocumentId(req.user.uid, invoiceId)).get();

    if (!snapshot.exists || snapshot.data().ownerUid !== req.user.uid) {
      return res.status(404).json({ error: "Invoice not registered" });
    }

    const data = snapshot.data();
    res.json({
      success: true,
      unlocked: data.unlocked === true,
      legacy: data.legacy === true,
      included: data.included === true
    });
  } catch (error) {
    console.error("Invoice status lookup failed:", error.message);
    res.status(500).json({ error: "Unable to check invoice status" });
  }
});

// Register a newly created invoice.
// The server decides whether it is included or requires extra payment.
app.post("/register-invoice", authenticate, async (req, res) => {
  try {
    const uid = req.user.uid;
    const invoiceId = String(req.body.invoiceId || "");
    const invoiceNo = String(req.body.invoiceNo || "");

    if (
      !/^[a-zA-Z0-9_-]{1,100}$/.test(invoiceId) ||
      !invoiceNo ||
      invoiceNo.length > 100
    ) {
      return res.status(400).json({ error: "Invalid invoice details" });
    }

    const invoiceRef = db.collection("invoices")
      .doc(invoiceDocumentId(uid, invoiceId));
    const subscriptionRef = db.collection("subscriptions").doc(uid);
    const now = Timestamp.now();

    const result = await db.runTransaction(async transaction => {
      const invoiceSnapshot = await transaction.get(invoiceRef);

      if (invoiceSnapshot.exists) {
        const existing = invoiceSnapshot.data();
        if (existing.ownerUid !== uid) {
          throw new Error("Invoice access denied");
        }

        return {
          alreadyRegistered: true,
          unlocked: existing.unlocked === true,
          requiresPayment: existing.unlocked !== true
        };
      }

      const subscriptionSnapshot = await transaction.get(subscriptionRef);

      if (!subscriptionSnapshot.exists) {
        throw new Error("Active subscription not found");
      }

      const subscription = subscriptionSnapshot.data();
      const normalized = promotePeriods(subscription, now.toDate());
      const current = normalized.current;

      if (!current || !plans[current.plan]) {
        throw new Error("Subscription expired");
      }

      const end = toDate(current.endDate);
      if (!end || end <= now.toDate()) {
        throw new Error("Subscription expired");
      }

      const unlimited = current.quota === null;
      const used = Number(current.used || 0);
      const included = unlimited || used < current.quota;

      const updatedCurrent = {
        ...current,
        used: included ? used + 1 : used
      };

      transaction.set(subscriptionRef,
        subscriptionData(uid, updatedCurrent, normalized.queued, now),
        { merge: true }
      );

      transaction.create(invoiceRef, {
        ownerUid: uid,
        invoiceId,
        invoiceNo,
        unlocked: included,
        included,
        createdAt: now
      });

      return {
        alreadyRegistered: false,
        unlocked: included,
        requiresPayment: !included,
        quota: current.quota,
        used: updatedCurrent.used
      };
    });

    res.json({ success: true, ...result });
  } catch (error) {
    console.error("Invoice registration failed:", error.message);
    res.status(400).json({ error: error.message });
  }
});

// Create ₹29 extra invoice unlock order.
app.post("/create-invoice-unlock-order", authenticate, async (req, res) => {
  try {
    const uid = req.user.uid;
    const invoiceId = String(req.body.invoiceId || "");

    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(invoiceId)) {
      return res.status(400).json({ error: "Invalid invoice ID" });
    }

    const invoiceRef = db.collection("invoices")
      .doc(invoiceDocumentId(uid, invoiceId));

    const invoiceSnapshot = await invoiceRef.get();

    if (!invoiceSnapshot.exists ||
        invoiceSnapshot.data().ownerUid !== uid) {
      return res.status(404).json({ error: "Invoice not found" });
    }

    if (invoiceSnapshot.data().unlocked === true) {
      return res.status(409).json({ error: "Invoice already unlocked" });
    }

    const order = await razorpay.orders.create({
      amount: EXTRA_INVOICE_AMOUNT,
      currency: "INR",
      receipt: `inv_${uid}_${Date.now()}`
    });

    await db.collection("pendingOrders").doc(order.id).set({
      uid,
      type: "invoice_unlock",
      invoiceId,
      amount: EXTRA_INVOICE_AMOUNT,
      status: "created",
      createdAt: FieldValue.serverTimestamp()
    });

    res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: process.env.RAZORPAY_KEY_ID
    });
  } catch (error) {
    console.error("Invoice unlock order failed:", error.message);
    res.status(500).json({ error: "Unable to create unlock order" });
  }
});

// Verify ₹29 invoice unlock payment.
app.post("/verify-invoice-unlock-payment", authenticate, async (req, res) => {
  try {
    const success = await processPayment({
      uid: req.user.uid,
      razorpay_order_id: req.body.razorpay_order_id,
      razorpay_payment_id: req.body.razorpay_payment_id,
      razorpay_signature: req.body.razorpay_signature,
      expectedType: "invoice_unlock"
    });

    res.json({
      success,
      message: "Invoice permanently unlocked"
    });
  } catch (error) {
    console.error("Invoice unlock verification failed:", error.message);
    res.status(400).json({ error: "Invoice payment verification failed" });
  }
});

// Android Razorpay callback.
app.post("/razorpay-callback", async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature
    } = req.body;

    if (!razorpay_order_id) {
      return res.status(400).send("Order ID missing");
    }

    const pendingSnapshot = await db.collection("pendingOrders")
      .doc(razorpay_order_id).get();

    if (!pendingSnapshot.exists) {
      return res.status(400).send("Order not found");
    }

    await processPayment({
      uid: pendingSnapshot.data().uid,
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

// ================= ADMIN NOTIFICATION API =================

// This middleware must run after authenticate so req.user is available.
function requireAdmin(req, res, next) {
  if (req.user?.admin !== true) {
    return res.status(403).json({ error: "Admin access required" });
  }
  return next();
}

// Send a push notification to all registered devices or selected users.
app.post(
  "/admin/send-notification",
  authenticate,
  requireAdmin,
  async (req, res) => {
    try {
      const title = typeof req.body.title === "string" ? req.body.title.trim() : "";
      const body = typeof req.body.body === "string" ? req.body.body.trim() : "";
      const target = req.body.target;
      const userIds = req.body.userIds;

      if (!title || !body || title.length > 100 || body.length > 500) {
        return res.status(400).json({
          error: "Title is required (max 100 characters) and message is required (max 500 characters)"
        });
      }

      if (target !== "all" && target !== "selected") {
        return res.status(400).json({ error: "Target must be 'all' or 'selected'" });
      }

      let tokenDocs = [];

      if (target === "all") {
        const snapshot = await db.collectionGroup("fcmTokens").get();
        tokenDocs = snapshot.docs;
      } else {
        if (
          !Array.isArray(userIds) ||
          userIds.length < 1 ||
          userIds.length > 100 ||
          userIds.some(uid => typeof uid !== "string" || !uid.trim())
        ) {
          return res.status(400).json({
            error: "Provide between 1 and 100 valid user IDs"
          });
        }

        const uniqueUserIds = [...new Set(userIds)];
        const userTokenSnapshots = await Promise.all(
          uniqueUserIds.map(uid =>
            db.collection("users").doc(uid).collection("fcmTokens").get()
          )
        );
        tokenDocs = userTokenSnapshots.flatMap(snapshot => snapshot.docs);
      }

      // Remove empty values and duplicate FCM tokens before sending.
      const tokens = [...new Set(
        tokenDocs
          .map(tokenDoc => tokenDoc.data().token)
          .filter(token => typeof token === "string" && token.trim())
      )];

      if (tokens.length === 0) {
        return res.status(404).json({ error: "No registered devices found" });
      }

      const historyRef = db.collection("notifications").doc();
      let successCount = 0;
      let failureCount = 0;

      // Firebase Admin supports up to 500 registration tokens per multicast call.
      for (let i = 0; i < tokens.length; i += 500) {
        const batchTokens = tokens.slice(i, i + 500);
        const result = await admin.messaging().sendEachForMulticast({
          tokens: batchTokens,
          notification: { title, body },
          data: {
            type: "announcement",
            notificationId: historyRef.id
          },
          android: {
            priority: "high",
            notification: { channelId: "default" }
          }
        });

        successCount += result.successCount;
        failureCount += result.failureCount;
      }

      await historyRef.set({
        title,
        body,
        target,
        selectedUserCount: target === "selected" ? [...new Set(userIds)].length : null,
        sentBy: req.user.uid,
        totalDevices: tokens.length,
        successCount,
        failureCount,
        sentAt: FieldValue.serverTimestamp()
      });

      return res.json({
        success: true,
        totalDevices: tokens.length,
        successCount,
        failureCount,
        notificationId: historyRef.id
      });
    } catch (error) {
      console.error("Admin notification send failed:", error);
      return res.status(500).json({ error: "Notification sending failed" });
    }
  }
);

// Return the latest 50 notifications for the admin dashboard.
app.get(
  "/admin/notification-history",
  authenticate,
  requireAdmin,
  async (req, res) => {
    try {
      const snapshot = await db
        .collection("notifications")
        .orderBy("sentAt", "desc")
        .limit(50)
        .get();

      const history = snapshot.docs.map(notificationDoc => ({
        id: notificationDoc.id,
        ...notificationDoc.data()
      }));

      return res.json({ success: true, history });
    } catch (error) {
      console.error("Admin notification history failed:", error);
      return res.status(500).json({ error: "Unable to load notification history" });
    }
  }
);

// ================= END ADMIN NOTIFICATION API =================


// ================= SHOP CREATION API =================

app.post("/api/shops/create", authenticate, async (req, res) => {
  try {
    const uid = req.user.uid;
    const shopName = typeof req.body.shopName === "string"
      ? req.body.shopName.trim()
      : "";

    if (shopName.length < 2 || shopName.length > 80) {
      return res.status(400).json({
        error: "Shop name must be between 2 and 80 characters"
      });
    }

    const userRef = db.collection("users").doc(uid);
    const shopRef = db.collection("shops").doc();
    const memberRef = shopRef.collection("members").doc(uid);

    const result = await db.runTransaction(async (transaction) => {
      const userSnap = await transaction.get(userRef);

      if (!userSnap.exists) {
        throw new Error("USER_PROFILE_NOT_FOUND");
      }

      const userData = userSnap.data();

      if (userData.shopId) {
        return {
          alreadyExists: true,
          shopId: userData.shopId
        };
      }

      const now = FieldValue.serverTimestamp();

      transaction.create(shopRef, {
        name: shopName,
        ownerUid: uid,
        createdAt: now,
        updatedAt: now
      });

      transaction.create(memberRef, {
        role: "owner",
        status: "active",
        joinedAt: now
      });

      transaction.update(userRef, {
        shopId: shopRef.id
      });

      return {
        alreadyExists: false,
        shopId: shopRef.id
      };
    });

    if (result.alreadyExists) {
      return res.status(409).json({
        error: "This account already has a shop",
        shopId: result.shopId
      });
    }

    return res.status(201).json({
      success: true,
      message: "Shop created successfully",
      shopId: result.shopId
    });

  } catch (error) {
    if (error.message === "USER_PROFILE_NOT_FOUND") {
      return res.status(404).json({
        error: "User profile not found"
      });
    }

    console.error("Shop creation failed:", error);

    return res.status(500).json({
      error: "Unable to create shop"
    });
  }
});

// ================= END SHOP CREATION API =================



// ================= META LEAD ADS CRM INTEGRATION =================
const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v27.0';
const META_GRAPH = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
const META_REDIRECT_URI = process.env.META_REDIRECT_URI || 'https://noddsk-gst-payment-api.onrender.com/api/meta/callback';
const META_VERIFY_TOKEN = process.env.META_WEBHOOK_VERIFY_TOKEN || '';

function metaEncrypt(value) {
  const keyText = process.env.META_TOKEN_ENCRYPTION_KEY || '';
  if (!(Buffer.byteLength(keyText) === 32 || /^[a-f0-9]{64}$/i.test(keyText))) throw new Error('META_TOKEN_ENCRYPTION_KEY must be exactly 32 bytes');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ( /^[a-f0-9]{64}$/i.test(keyText) ? Buffer.from(keyText, 'hex') : Buffer.from(keyText) ), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}.${cipher.getAuthTag().toString('hex')}.${encrypted.toString('hex')}`;
}
function metaDecrypt(value) {
  const [ivHex, tagHex, dataHex] = String(value || '').split('.');
  const keyText = process.env.META_TOKEN_ENCRYPTION_KEY || '';
  if (!(Buffer.byteLength(keyText) === 32 || /^[a-f0-9]{64}$/i.test(keyText)) || !ivHex || !tagHex || !dataHex) throw new Error('Meta token encryption configuration is invalid');
  const decipher = crypto.createDecipheriv('aes-256-gcm', ( /^[a-f0-9]{64}$/i.test(keyText) ? Buffer.from(keyText, 'hex') : Buffer.from(keyText) ), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
}
async function metaFetch(path, params = {}, method = 'GET') {
  const url = new URL(`${META_GRAPH}/${String(path).replace(/^\//, '')}`);
  const options = { method, headers: { 'Content-Type': 'application/json' } };
  if (method === 'GET') Object.entries(params).forEach(([k,v]) => url.searchParams.set(k, String(v)));
  else options.body = JSON.stringify(params);
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error?.message || `Meta API returned ${response.status}`);
  return data;
}
async function getUserShop(uid) {
  const userSnap = await db.collection('users').doc(uid).get();
  const shopId = userSnap.exists ? userSnap.data().shopId : null;
  if (!shopId) throw new Error('CRM workspace not found');
  const memberSnap = await db.collection('shops').doc(shopId).collection('members').doc(uid).get();
  if (!memberSnap.exists || memberSnap.data().status !== 'active') throw new Error('Active workspace membership required');
  return shopId;
}
async function getMetaIntegration(shopId) {
  const ref = db.collection('shops').doc(shopId).collection('integrations').doc('meta');
  const snap = await ref.get();
  return { ref, data: snap.exists ? snap.data() : {} };
}
function metaLeadFields(fieldData = []) {
  const values = {};
  for (const field of fieldData) values[String(field.name || '').toLowerCase()] = Array.isArray(field.values) ? field.values[0] : field.values;
  const pick = (...keys) => { for (const key of keys) if (values[key]) return String(values[key]); return ''; };
  return {
    name: pick('full_name','name','first_name') || [pick('first_name'),pick('last_name')].filter(Boolean).join(' '),
    phone: pick('phone_number','phone','mobile_number'),
    email: pick('email'),
    notes: 'Imported automatically from Meta Lead Ads',
    source: 'Facebook Ads',
    status: 'New'
  };
}
async function receiveMetaLead({pageId, leadgenId, formId, adId, adgroupId, createdTime}) {
  // One Meta Page can be connected to more than one QKBILL workspace.
  // Keep one mapping per (Page, workspace), never a global pageId -> shopId mapping.
  const mappingsSnap = await db.collection('metaPageSubscriptions')
    .where('pageId', '==', String(pageId)).get();
  if (mappingsSnap.empty) return { skipped: true, reason: 'Page is not connected' };

  const outcomes = [];
  for (const mappingDoc of mappingsSnap.docs) {
    const mapping = mappingDoc.data();
    const formKey = String(formId || '');
    if (!mapping.enabled || !Array.isArray(mapping.selectedForms) ||
        !mapping.selectedForms.includes(formKey)) continue;

    const token = metaDecrypt(mapping.pageTokenEncrypted);
    const lead = await metaFetch(String(leadgenId), {
      fields: 'id,created_time,field_data,form_id,ad_id,adset_id,campaign_id',
      access_token: token
    });
    const fields = metaLeadFields(lead.field_data || []);
    const leadRef = db.collection('shops').doc(mapping.shopId)
      .collection('leads').doc(`meta_${String(leadgenId)}`);

    await db.runTransaction(async tx => {
      const existing = await tx.get(leadRef);
      if (existing.exists) return;
      tx.create(leadRef, {
        ...fields,
        source: 'Facebook Ads',
        metaLeadId: String(leadgenId),
        metaPageId: String(pageId),
        metaPageName: mapping.pageName || '',
        metaFormId: String(formId || lead.form_id || ''),
        metaAdId: String(adId || lead.ad_id || ''),
        metaAdsetId: String(adgroupId || lead.adset_id || ''),
        metaCampaignId: String(lead.campaign_id || ''),
        metaCreatedTime: lead.created_time || createdTime || null,
        createdBy: 'meta-integration',
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    });

    // Newly imported Meta leads are automatically routed by round robin.
    const savedLead = await leadRef.get();
    if (savedLead.exists && !savedLead.data().assignedTo) {
      const activeSales = await crmGetActiveSalesStaff(mapping.shopId);
      if (activeSales.length) {
        await crmAssignOneLead({
          shopId: mapping.shopId,
          leadId: leadRef.id,
          assignedBy: 'system:round_robin',
          method: 'round_robin',
          salesStaff: activeSales
        });
      }
    }
    outcomes.push({ shopId: mapping.shopId, received: true });
  }
  return { outcomes };
}

app.get('/api/meta/connect', authenticate, async (req, res) => {
  try {
    if (!process.env.META_APP_ID || !process.env.META_APP_SECRET ||
        !META_VERIFY_TOKEN || !process.env.META_TOKEN_ENCRYPTION_KEY) {
      return res.status(503).json({ error: 'QKBILL Meta integration is being configured. Please try again later.' });
    }
    const shopId = await getUserShop(req.user.uid);
    const state = crypto.randomBytes(32).toString('hex');
    await db.collection('metaOAuthStates').doc(state).set({
      uid: req.user.uid, shopId, createdAt: Timestamp.now(),
      expiresAt: Timestamp.fromDate(new Date(Date.now() + 10 * 60 * 1000))
    });
    const params = new URLSearchParams({
      client_id: process.env.META_APP_ID,
      redirect_uri: META_REDIRECT_URI,
      state,
      response_type: 'code',
      scope: 'pages_show_list,pages_read_engagement,pages_manage_metadata,leads_retrieval'
    });
    res.json({ authUrl: `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth?${params.toString()}` });
  } catch (error) {
    console.error('Meta connect init failed:', error);
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/meta/callback', async (req, res) => {
  const crmUrl = 'https://nodbilling.web.app/crm.html';
  try {
    const { code, state, error: oauthError } = req.query;
    if (oauthError) return res.redirect(`${crmUrl}?meta=denied`);
    if (!code || !state) return res.status(400).send('Missing Meta OAuth code or state');

    const stateRef = db.collection('metaOAuthStates').doc(String(state));
    const stateSnap = await stateRef.get();
    if (!stateSnap.exists) return res.status(400).send('OAuth state is invalid or already used.');
    const stateData = stateSnap.data();
    if (!stateData.expiresAt || stateData.expiresAt.toDate() < new Date()) {
      await stateRef.delete();
      return res.status(400).send('OAuth state expired. Please connect again.');
    }
    const { uid, shopId } = stateData;
    await stateRef.delete();

    const tokenData = await metaFetch('oauth/access_token', {
      client_id: process.env.META_APP_ID,
      client_secret: process.env.META_APP_SECRET,
      redirect_uri: META_REDIRECT_URI,
      code: String(code)
    });
    const longData = await metaFetch('oauth/access_token', {
      grant_type: 'fb_exchange_token',
      client_id: process.env.META_APP_ID,
      client_secret: process.env.META_APP_SECRET,
      fb_exchange_token: tokenData.access_token
    });
    const userToken = longData.access_token || tokenData.access_token;
    const pagesData = await metaFetch('me/accounts', {
      fields: 'id,name,access_token,tasks,instagram_business_account{id,username}',
      limit: 100,
      access_token: userToken
    });
    const pages = (pagesData.data || []).filter(p => p.id && p.access_token).map(page => ({
      id: String(page.id),
      name: page.name || 'Facebook Page',
      pageTokenEncrypted: metaEncrypt(page.access_token),
      instagram: page.instagram_business_account || null,
      tasks: page.tasks || []
    }));
    const { ref, data: oldData } = await getMetaIntegration(shopId);
    await ref.set({
      connected: true,
      connectedBy: uid,
      connectedAt: FieldValue.serverTimestamp(),
      pages,
      selectedPageIds: oldData.selectedPageIds || [],
      selectedForms: oldData.selectedForms || [],
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return res.redirect(`${crmUrl}?meta=connected`);
  } catch (error) {
    console.error('Meta OAuth callback failed:', error);
    return res.redirect(`${crmUrl}?meta=error`);
  }
});

app.get('/api/meta/status', authenticate, async (req, res) => {
  try {
    const shopId = await getUserShop(req.user.uid);
    const { data } = await getMetaIntegration(shopId);
    res.json({
      configured: !!process.env.META_APP_ID,
      connected: !!data.connected,
      pages: (data.pages || []).map(p => ({
        id: p.id, name: p.name, instagram: p.instagram || null,
        selected: (data.selectedPageIds || []).includes(p.id)
      })),
      selectedForms: data.selectedForms || []
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/meta/forms', authenticate, async (req, res) => {
  try {
    const shopId = await getUserShop(req.user.uid);
    const { data } = await getMetaIntegration(shopId);
    const page = (data.pages || []).find(p => p.id === String(req.query.pageId));
    if (!page) return res.status(404).json({ error: 'Connected Page not found for this workspace.' });
    const result = await metaFetch(`${page.id}/leadgen_forms`, {
      fields: 'id,name,status,leads_count,locale,created_time',
      limit: 100,
      access_token: metaDecrypt(page.pageTokenEncrypted)
    });
    res.json({
      forms: (result.data || []).map(f => ({
        id: String(f.id), name: f.name, status: f.status,
        leadsCount: f.leads_count || 0, createdTime: f.created_time || null
      }))
    });
  } catch (e) {
    console.error('Meta forms fetch failed:', e);
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/meta/select', authenticate, async (req, res) => {
  try {
    const shopId = await getUserShop(req.user.uid);
    const { data, ref } = await getMetaIntegration(shopId);
    const pageIds = [...new Set((Array.isArray(req.body.pageIds) ? req.body.pageIds : []).map(String))];
    const formIds = [...new Set((Array.isArray(req.body.formIds) ? req.body.formIds : []).map(String))];
    if (!pageIds.length) return res.status(400).json({ error: 'Select at least one Facebook Page.' });
    if (!formIds.length) return res.status(400).json({ error: 'Select at least one Lead Form.' });

    const pages = (data.pages || []).filter(p => pageIds.includes(p.id));
    if (pages.length !== pageIds.length) return res.status(400).json({ error: 'One or more Pages do not belong to this workspace.' });

    // Verify every selected form belongs to one of the selected Pages.
    const verifiedFormsByPage = {};
    for (const page of pages) {
      const token = metaDecrypt(page.pageTokenEncrypted);
      const formsResult = await metaFetch(`${page.id}/leadgen_forms`, {
        fields: 'id,status', limit: 100, access_token: token
      });
      verifiedFormsByPage[page.id] = (formsResult.data || []).map(f => String(f.id));
    }
    const selectedPageFormIds = new Set(Object.values(verifiedFormsByPage).flat());
    const invalid = formIds.filter(id => !selectedPageFormIds.has(id));
    if (invalid.length) return res.status(400).json({ error: 'A selected Lead Form does not belong to the selected Pages. Refresh forms and try again.' });

    // Subscribe the QKBILL central Meta app to each selected Page.
    for (const page of pages) {
      const token = metaDecrypt(page.pageTokenEncrypted);
      await metaFetch(`${page.id}/subscribed_apps`, {
        subscribed_fields: 'leadgen', access_token: token
      }, 'POST');
      const pageFormIds = formIds.filter(id => verifiedFormsByPage[page.id].includes(id));
      const mappingId = `${page.id}_${shopId}`;
      await db.collection('metaPageSubscriptions').doc(mappingId).set({
        pageId: page.id, shopId, pageTokenEncrypted: page.pageTokenEncrypted,
        pageName: page.name, selectedForms: pageFormIds, enabled: true,
        connectedBy: req.user.uid, updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }

    // Disable old workspace mappings that are no longer selected.
    const existingMappings = await db.collection('metaPageSubscriptions')
      .where('shopId', '==', shopId).get();
    const batch = db.batch();
    existingMappings.docs.forEach(d => {
      if (!pageIds.includes(d.data().pageId)) batch.set(d.ref, {
        enabled: false, updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    });
    await batch.commit();

    await ref.set({
      selectedPageIds: pageIds, selectedForms: formIds,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });

    res.json({ success: true, message: 'Meta connected. New leads from selected forms will sync automatically.' });
  } catch (e) {
    console.error('Meta page subscription failed:', e);
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/meta/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' &&
      req.query['hub.verify_token'] === META_VERIFY_TOKEN) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  return res.sendStatus(403);
});

app.post('/api/meta/webhook', async (req, res) => {
  try {
    const signature = req.get('x-hub-signature-256') || '';
    const raw = req.rawBody;
    if (!process.env.META_APP_SECRET || !raw || !signature.startsWith('sha256=')) {
      return res.sendStatus(401);
    }
    const expected = 'sha256=' + crypto.createHmac('sha256', process.env.META_APP_SECRET).update(raw).digest('hex');
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);

    res.sendStatus(200);
    if (req.body?.object !== 'page') return;
    for (const entry of (req.body.entry || [])) {
      for (const change of (entry.changes || [])) {
        if (change.field !== 'leadgen') continue;
        const v = change.value || {};
        receiveMetaLead({
          pageId: entry.id, leadgenId: v.leadgen_id, formId: v.form_id,
          adId: v.ad_id, adgroupId: v.adgroup_id, createdTime: v.created_time
        }).catch(err => console.error('Meta lead sync failed:', err));
      }
    }
  } catch (error) {
    console.error('Meta webhook failed:', error);
    if (!res.headersSent) res.sendStatus(500);
  }
});
// ================= END META LEAD ADS INTEGRATION =================



// ================= CRM STAFF & LEAD ASSIGNMENT API =================
// CRM membership is authoritative at shops/{shopId}/members/{uid}.
// Never create Firebase Auth users from the browser; use these Admin SDK routes.

const CRM_ROLES = new Set([
  "owner", "admin", "manager", "sales_executive", "telecaller", "accountant"
]);
const CRM_SALES_ROLES = new Set(["sales_executive", "telecaller"]);
const CRM_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function crmCleanString(value, max = 120) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function crmRole(member) {
  return String(member?.role || "member").toLowerCase().replace(/[\s-]+/g, "_");
}

async function getCrmContext(uid) {
  const userSnap = await db.collection("users").doc(uid).get();
  const shopId = userSnap.exists ? userSnap.data().shopId : null;
  if (!shopId) throw new Error("CRM workspace not found");

  const memberRef = db.collection("shops").doc(shopId)
    .collection("members").doc(uid);
  const memberSnap = await memberRef.get();

  if (!memberSnap.exists || memberSnap.data().status !== "active") {
    throw new Error("Active workspace membership required");
  }

  return {
    shopId,
    role: crmRole(memberSnap.data()),
    member: memberSnap.data(),
    memberRef
  };
}

async function crmAuthenticate(req, res, next) {
  try {
    req.crm = await getCrmContext(req.user.uid);
    return next();
  } catch (error) {
    return res.status(403).json({ error: error.message || "CRM access denied" });
  }
}

function crmRequireRoles(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.crm?.role)) {
      return res.status(403).json({ error: "You do not have permission to perform this action" });
    }
    return next();
  };
}

function crmStaffRefs(shopId, uid) {
  const shopRef = db.collection("shops").doc(shopId);
  return {
    shopRef,
    memberRef: shopRef.collection("members").doc(uid),
    teamRef: shopRef.collection("team").doc(uid),
    userRef: db.collection("users").doc(uid)
  };
}

async function crmGetActiveSalesStaff(shopId) {
  const snapshot = await db.collection("shops").doc(shopId)
    .collection("members").where("status", "==", "active").get();

  return snapshot.docs
    .map(doc => ({ uid: doc.id, ...doc.data() }))
    .filter(member => CRM_SALES_ROLES.has(crmRole(member)))
    .sort((a, b) => a.uid.localeCompare(b.uid));
}

async function crmAssignOneLead({ shopId, leadId, assignedTo, assignedBy, method, salesStaff }) {
  const leadRef = db.collection("shops").doc(shopId).collection("leads").doc(leadId);
  const cursorRef = db.collection("shops").doc(shopId)
    .collection("crmMeta").doc("leadAssignment");
  const historyRef = leadRef.collection("assignmentHistory").doc();

  return db.runTransaction(async tx => {
    const leadSnap = await tx.get(leadRef);
    if (!leadSnap.exists) throw new Error(`Lead not found: ${leadId}`);

    // Round-robin from the CRM UI is intended for unassigned leads only.
    // Check inside the transaction to prevent concurrent requests from
    // assigning a lead that another request has already claimed.
    const leadData = leadSnap.data();
    if (method === "round_robin" && leadData.assignedTo) {
      return null;
    }

    let targetUid = assignedTo || "";
    if (method === "round_robin" || method === "inactive_reassignment") {
      if (!salesStaff.length) throw new Error("No active Sales Executive or Telecaller is available");
      const cursorSnap = await tx.get(cursorRef);
      const lastUid = cursorSnap.exists ? cursorSnap.data().lastAssignedUid : "";
      let index = salesStaff.findIndex(person => person.uid === lastUid);
      index = (index + 1) % salesStaff.length;
      targetUid = salesStaff[index].uid;
      tx.set(cursorRef, {
        lastAssignedUid: targetUid,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }

    const target = salesStaff.find(person => person.uid === targetUid);
    if (!target) throw new Error("Target employee is not an active Sales Executive or Telecaller");

    const targetName = crmCleanString(target.displayName || target.name || target.email || targetUid, 120);
    const previous = leadSnap.data().assignedTo || null;
    const assignment = {
      assignedTo: targetUid,
      assignedToName: targetName,
      assignedBy,
      assignedAt: FieldValue.serverTimestamp(),
      assignmentMethod: method,
      updatedAt: FieldValue.serverTimestamp()
    };

    tx.set(leadRef, assignment, { merge: true });
    tx.create(historyRef, {
      leadId,
      fromUid: previous,
      toUid: targetUid,
      assignedBy,
      method,
      createdAt: FieldValue.serverTimestamp()
    });

    return { leadId, assignedTo: targetUid, assignedToName: targetName };
  });
}

// List workspace staff. Only Owner/Admin/Manager can view the directory.
app.get("/api/crm/staff", authenticate, crmAuthenticate,
  crmRequireRoles("owner", "admin", "manager"), async (req, res) => {
    try {
      const snapshot = await db.collection("shops").doc(req.crm.shopId)
        .collection("members").get();
      const staff = snapshot.docs.map(doc => {
        const data = doc.data();
        return {
          uid: doc.id,
          displayName: data.displayName || "",
          email: data.email || "",
          phone: data.phone || "",
          department: data.department || "",
          role: crmRole(data),
          status: data.status || "inactive",
          joinedAt: data.joinedAt || null
        };
      });
      return res.json({ success: true, staff });
    } catch (error) {
      console.error("CRM staff list failed:", error);
      return res.status(500).json({ error: "Unable to load staff" });
    }
  }
);

// Create a Firebase Authentication account with an admin-set initial password.
// Passwords are handled only by Firebase Authentication and are never stored in Firestore.
app.post("/api/crm/staff/create", authenticate, crmAuthenticate,
  crmRequireRoles("owner", "admin"), async (req, res) => {
    let createdAuthUser = null;
    try {
      const email = crmCleanString(req.body.email, 254).toLowerCase();
      const displayName = crmCleanString(req.body.displayName, 120);
      const phone = crmCleanString(req.body.phone, 30);
      const department = crmCleanString(req.body.department, 80);
      const password = typeof req.body.password === "string" ? req.body.password : "";
      const role = String(req.body.role || "sales_executive").toLowerCase().replace(/[\\s-]+/g, "_");

      if (!CRM_EMAIL_RE.test(email)) return res.status(400).json({ error: "Enter a valid employee email" });
      if (displayName.length < 2) return res.status(400).json({ error: "Employee name must contain at least 2 characters" });
      if (password.length < 8 || password.length > 128) return res.status(400).json({ error: "Password must be between 8 and 128 characters" });
      if (!CRM_ROLES.has(role) || role === "owner" || role === "admin") {
        return res.status(400).json({ error: "Choose a permitted employee role" });
      }

      let authUser;
      try {
        authUser = await admin.auth().createUser({
          email,
          password,
          displayName,
          disabled: false
        });
        createdAuthUser = authUser;
      } catch (error) {
        if (error.code === "auth/email-already-exists") {
          return res.status(409).json({ error: "An account with this email already exists. Ask the employee to sign in or use a different email." });
        }
        throw error;
      }

      const uid = authUser.uid;
      const refs = crmStaffRefs(req.crm.shopId, uid);
      const existingProfile = await refs.userRef.get();
      if (existingProfile.exists && existingProfile.data().shopId &&
          existingProfile.data().shopId !== req.crm.shopId) {
        await admin.auth().deleteUser(uid);
        createdAuthUser = null;
        return res.status(409).json({ error: "This account is already linked to another workspace" });
      }

      const now = FieldValue.serverTimestamp();
      const batch = db.batch();
      batch.set(refs.userRef, {
        shopId: req.crm.shopId,
        displayName,
        email,
        updatedAt: now
      }, { merge: true });
      batch.set(refs.memberRef, {
        displayName, email, phone, department, role,
        status: "active",
        createdBy: req.user.uid,
        joinedAt: now,
        updatedAt: now
      }, { merge: true });
      batch.set(refs.teamRef, {
        uid, displayName, email, phone, department, role,
        status: "active",
        createdBy: req.user.uid,
        createdAt: now,
        updatedAt: now
      }, { merge: true });
      await batch.commit();

      return res.status(201).json({
        success: true,
        uid,
        email,
        message: "Employee account created with the admin-set initial password."
      });
    } catch (error) {
      if (createdAuthUser?.uid) {
        try { await admin.auth().deleteUser(createdAuthUser.uid); } catch (_) {}
      }
      console.error("CRM staff creation failed:", error);
      return res.status(500).json({ error: "Unable to create employee account" });
    }
  }
);

// Update employee profile and optionally set a new password through Firebase Authentication.
app.post("/api/crm/staff/update", authenticate, crmAuthenticate,
  crmRequireRoles("owner", "admin"), async (req, res) => {
    try {
      const uid = crmCleanString(req.body.uid, 128);
      if (!uid || uid === req.user.uid) return res.status(400).json({ error: "A valid employee UID is required" });

      const refs = crmStaffRefs(req.crm.shopId, uid);
      const memberSnap = await refs.memberRef.get();
      if (!memberSnap.exists || memberSnap.data().status !== "active") {
        return res.status(404).json({ error: "Active employee not found" });
      }

      const currentRole = crmRole(memberSnap.data());
      if (currentRole === "owner") return res.status(403).json({ error: "Owner role cannot be changed here" });

      const updates = { updatedAt: FieldValue.serverTimestamp() };
      if (req.body.displayName !== undefined) {
        const value = crmCleanString(req.body.displayName, 120);
        if (value.length < 2) return res.status(400).json({ error: "Invalid employee name" });
        updates.displayName = value;
      }
      if (req.body.phone !== undefined) updates.phone = crmCleanString(req.body.phone, 30);
      if (req.body.department !== undefined) updates.department = crmCleanString(req.body.department, 80);

      const newPassword = typeof req.body.password === "string" ? req.body.password : "";
      if (newPassword && (newPassword.length < 8 || newPassword.length > 128)) {
        return res.status(400).json({ error: "New password must be between 8 and 128 characters" });
      }

      if (req.body.role !== undefined) {
        const role = String(req.body.role).toLowerCase().replace(/[\\s-]+/g, "_");
        if (!CRM_ROLES.has(role) || role === "owner" || role === "admin") {
          return res.status(400).json({ error: "Invalid employee role" });
        }
        updates.role = role;
      }

      const authUpdates = {};
      if (updates.displayName !== undefined) authUpdates.displayName = updates.displayName;
      if (newPassword) authUpdates.password = newPassword;
      if (Object.keys(authUpdates).length) await admin.auth().updateUser(uid, authUpdates);

      const batch = db.batch();
      batch.set(refs.memberRef, updates, { merge: true });
      batch.set(refs.teamRef, updates, { merge: true });
      if (updates.displayName !== undefined) {
        batch.set(refs.userRef, { displayName: updates.displayName, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      }
      await batch.commit();

      return res.json({
        success: true,
        message: newPassword ? "Employee details and password updated" : "Employee updated"
      });
    } catch (error) {
      console.error("CRM staff update failed:", error);
      return res.status(500).json({ error: "Unable to update employee" });
    }
  }
);


// Deactivate login and membership, then redistribute that employee's pending leads.
app.post("/api/crm/staff/deactivate", authenticate, crmAuthenticate,
  crmRequireRoles("owner", "admin"), async (req, res) => {
    try {
      const uid = crmCleanString(req.body.uid, 128);
      if (!uid || uid === req.user.uid) return res.status(400).json({ error: "A different employee UID is required" });

      const refs = crmStaffRefs(req.crm.shopId, uid);
      const memberSnap = await refs.memberRef.get();
      if (!memberSnap.exists) return res.status(404).json({ error: "Employee not found" });
      if (crmRole(memberSnap.data()) === "owner") return res.status(403).json({ error: "The workspace owner cannot be deactivated" });

      await admin.auth().updateUser(uid, { disabled: true });
      const batch = db.batch();
      batch.set(refs.memberRef, { status: "inactive", deactivatedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      batch.set(refs.teamRef, { status: "inactive", deactivatedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      await batch.commit();

      const activeSales = await crmGetActiveSalesStaff(req.crm.shopId);
      if (!activeSales.length) {
        return res.json({ success: true, reassigned: 0, warning: "Employee deactivated. No active Sales Executive or Telecaller is available to receive their pending leads." });
      }

      let reassigned = 0;
      const leadsRef = db.collection("shops").doc(req.crm.shopId).collection("leads");
      const pending = await leadsRef.where("assignedTo", "==", uid).get();
      for (const leadDoc of pending.docs) {
        await crmAssignOneLead({
          shopId: req.crm.shopId,
          leadId: leadDoc.id,
          assignedBy: req.user.uid,
          method: "inactive_reassignment",
          salesStaff: activeSales
        });
        reassigned++;
      }

      return res.json({ success: true, reassigned, message: "Employee deactivated and pending leads redistributed" });
    } catch (error) {
      console.error("CRM staff deactivation failed:", error);
      return res.status(500).json({ error: "Unable to deactivate employee" });
    }
  }
);

// Manual single/bulk assignment. Managers and workspace administrators may assign.
app.post("/api/crm/leads/assign", authenticate, crmAuthenticate,
  crmRequireRoles("owner", "admin", "manager"), async (req, res) => {
    try {
      const rawIds = Array.isArray(req.body.leadIds)
        ? req.body.leadIds
        : [req.body.leadId];
      const leadIds = [...new Set(rawIds.map(value => String(value || "").trim()).filter(Boolean))];
      if (!leadIds.length || leadIds.length > 200 ||
          leadIds.some(id => !/^[a-zA-Z0-9_-]{1,150}$/.test(id))) {
        return res.status(400).json({ error: "Provide between 1 and 200 valid lead IDs" });
      }

      const salesStaff = await crmGetActiveSalesStaff(req.crm.shopId);
      if (!salesStaff.length) return res.status(409).json({ error: "No active Sales Executive or Telecaller is available" });

      const automatic = req.body.method === "round_robin";
      const assignedTo = crmCleanString(req.body.assignedTo, 128);
      if (!automatic && !assignedTo) return res.status(400).json({ error: "Select an employee or use round_robin" });

      const results = [];
      let skippedAlreadyAssigned = 0;
      for (const leadId of leadIds) {
        const assignment = await crmAssignOneLead({
          shopId: req.crm.shopId,
          leadId,
          assignedTo: automatic ? null : assignedTo,
          assignedBy: req.user.uid,
          method: automatic ? "round_robin" : "manual",
          salesStaff
        });
        if (assignment) results.push(assignment);
        else skippedAlreadyAssigned++;
      }

      return res.json({
        success: true,
        assignedCount: results.length,
        skippedAlreadyAssigned,
        assignments: results
      });
    } catch (error) {
      console.error("CRM lead assignment failed:", error);
      return res.status(400).json({ error: error.message || "Unable to assign leads" });
    }
  }
);

// Explicit round-robin assignment for a batch of leads.
app.post("/api/crm/leads/auto-assign", authenticate, crmAuthenticate,
  crmRequireRoles("owner", "admin", "manager"), async (req, res) => {
    try {
      const rawIds = Array.isArray(req.body.leadIds) ? req.body.leadIds : [req.body.leadId];
      const leadIds = [...new Set(rawIds.map(value => String(value || "").trim()).filter(Boolean))];
      if (!leadIds.length || leadIds.length > 200 ||
          leadIds.some(id => !/^[a-zA-Z0-9_-]{1,150}$/.test(id))) {
        return res.status(400).json({ error: "Provide between 1 and 200 valid lead IDs" });
      }
      const salesStaff = await crmGetActiveSalesStaff(req.crm.shopId);
      if (!salesStaff.length) return res.status(409).json({ error: "No active Sales Executive or Telecaller is available" });

      const assignments = [];
      for (const leadId of leadIds) {
        const leadSnap = await db.collection("shops").doc(req.crm.shopId)
          .collection("leads").doc(leadId).get();
        if (!leadSnap.exists) throw new Error(`Lead not found: ${leadId}`);
        if (leadSnap.data().assignedTo) continue;
        const assignment = await crmAssignOneLead({
          shopId: req.crm.shopId,
          leadId,
          assignedBy: req.user.uid,
          method: "round_robin",
          salesStaff
        });
        if (assignment) assignments.push(assignment);
      }
      return res.json({
        success: true,
        assignedCount: assignments.length,
        skippedAlreadyAssigned: leadIds.length - assignments.length,
        assignments
      });
    } catch (error) {
      console.error("CRM auto assignment failed:", error);
      return res.status(400).json({ error: error.message || "Unable to auto-assign leads" });
    }
  }
);

// ================= END CRM STAFF & LEAD ASSIGNMENT API =================


app.listen(process.env.PORT || 3000, () => {
  console.log("NodDesk Payment Backend started");
});