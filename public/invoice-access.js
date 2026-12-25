import { auth, authReady } from "./firebase.js";

const API_URL = "https://noddsk-gst-payment-api.onrender.com";

async function api(path, body = {}) {
  await authReady;

  const user = auth.currentUser;
  if (!user) throw new Error("Please login again.");

  const token = await user.getIdToken();

  const response = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error || "Request failed.");
  }

  return data;
}

// Register a new invoice
export async function registerInvoice(invoiceId, invoiceNo) {
  return api("/register-invoice", {
    invoiceId: String(invoiceId),
    invoiceNo
  });
}

// Check invoice access
export async function getInvoiceStatus(invoiceId) {
  return api("/invoice-status", {
    invoiceId: String(invoiceId)
  });
}

// Migrate old invoices - one time only
export async function migrateLegacyInvoices(invoiceIds) {
  return api("/migrate-legacy-invoices", {
    invoiceIds: invoiceIds.map(String)
  });
}

// Permanently unlock invoice with ₹29 payment
export async function unlockInvoice(invoiceId) {
  const order = await api("/create-invoice-unlock-order", {
    invoiceId: String(invoiceId)
  });

  const nativePlugin = window.Capacitor?.Plugins?.RazorpayPlugin;
  let payment;

  if (window.Capacitor?.isNativePlatform?.()) {
    if (!nativePlugin?.startPayment) {
      throw new Error("Android payment plugin not found.");
    }

    payment = await nativePlugin.startPayment({
      key: order.keyId,
      amount: order.amount,
      currency: order.currency,
      name: "NodDesk Pvt Ltd",
      description: "Permanent invoice unlock",
      order_id: order.orderId,
      prefill: {
        email: auth.currentUser?.email || ""
      },
      theme: {
        color: "#08785b"
      }
    });
  } else {
    if (!window.Razorpay) {
      throw new Error("Razorpay Checkout could not load.");
    }

    payment = await new Promise((resolve, reject) => {
      const checkout = new window.Razorpay({
        key: order.keyId,
        amount: order.amount,
        currency: order.currency,
        name: "NodDesk Pvt Ltd",
        description: "Permanent invoice unlock",
        order_id: order.orderId,
        handler: resolve,
        modal: {
          ondismiss: () => reject(
            new Error("Payment cancelled.")
          )
        },
        theme: {
          color: "#08785b"
        }
      });

      checkout.on("payment.failed", () => {
        reject(new Error("Payment failed. Please try again."));
      });

      checkout.open();
    });
  }

  const orderId =
    payment?.razorpay_order_id ||
    payment?.razorpayOrderId ||
    payment?.orderId;

  const paymentId =
    payment?.razorpay_payment_id ||
    payment?.razorpayPaymentId ||
    payment?.paymentId;

  const signature =
    payment?.razorpay_signature ||
    payment?.razorpaySignature ||
    payment?.signature;

  if (!orderId || !paymentId || !signature) {
    throw new Error("Payment response incomplete.");
  }

  const result = await api("/verify-invoice-unlock-payment", {
    razorpay_order_id: orderId,
    razorpay_payment_id: paymentId,
    razorpay_signature: signature
  });

  if (!result.success) {
    throw new Error("Invoice unlock verification failed.");
  }

  return result;
}

// Global access
window.NodDeskInvoiceAccess = {
  registerInvoice,
  getInvoiceStatus,
  migrateLegacyInvoices,
  unlockInvoice
};