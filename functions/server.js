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


app.listen(process.env.PORT || 3000, () => {
  console.log("NodDesk Payment Backend started");
});

