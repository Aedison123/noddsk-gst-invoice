
import { auth, authReady } from "./firebase.js";

const API_URL = "https://noddsk-gst-payment-api.onrender.com";

let razorpayLoader;

function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve();

  if (!razorpayLoader) {
    razorpayLoader = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://checkout.razorpay.com/v1/checkout.js";
      script.onload = () =>
        window.Razorpay ? resolve() : reject(new Error("Razorpay failed to initialize."));
      script.onerror = () => reject(new Error("Could not load Razorpay. Check your internet connection."));
      document.head.appendChild(script);
    });
  }

  return razorpayLoader;
}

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

  const raw = await response.text();
  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Payment server returned an invalid response (${response.status}). Please try again.`);
  }

  if (!response.ok) {
    throw new Error(data.error || "Request failed.");
  }

  return data;
}

export async function registerInvoice(invoiceId, invoiceNo) {
  return api("/register-invoice", {
    invoiceId: String(invoiceId),
    invoiceNo
  });
}

export async function getInvoiceStatus(invoiceId) {
  return api("/invoice-status", {
    invoiceId: String(invoiceId)
  });
}

export async function migrateLegacyInvoices(invoiceIds) {
  return api("/migrate-legacy-invoices", {
    invoiceIds: invoiceIds.map(String)
  });
}

export async function unlockInvoice(invoiceId) {
  const order = await api("/create-invoice-unlock-order", {
    invoiceId: String(invoiceId)
  });

  const native = window.Capacitor?.isNativePlatform?.();

  if (native) {
    const plugin = window.Capacitor?.Plugins?.RazorpayPlugin;
    if (!plugin?.startPayment) {
      throw new Error("Android payment plugin not found.");
    }

    const payment = await plugin.startPayment({
      key: order.keyId,
      amount: order.amount,
      currency: order.currency,
      name: "NodDesk Pvt Ltd",
      description: "Permanent invoice unlock",
      order_id: order.orderId,
      prefill: { email: auth.currentUser?.email || "" },
      theme: { color: "#4438d0" }
    });

    const result = await api("/verify-invoice-unlock-payment", {
      razorpay_order_id: payment.razorpay_order_id || payment.razorpayOrderId || payment.orderId,
      razorpay_payment_id: payment.razorpay_payment_id || payment.razorpayPaymentId || payment.paymentId,
      razorpay_signature: payment.razorpay_signature || payment.razorpaySignature || payment.signature
    });

    if (!result.success) throw new Error("Payment verification failed.");
    return result;
  }

  await loadRazorpay();

  const payment = await new Promise((resolve, reject) => {
    const checkout = new window.Razorpay({
      key: order.keyId,
      amount: order.amount,
      currency: order.currency,
      name: "NodDesk Pvt Ltd",
      description: "Permanent invoice unlock",
      order_id: order.orderId,
      prefill: { email: auth.currentUser?.email || "" },
      theme: { color: "#4438d0" },
      handler: resolve,
      modal: {
        ondismiss: () => reject(new Error("Payment cancelled."))
      }
    });

    checkout.on("payment.failed", () => {
      reject(new Error("Payment failed. Please try again."));
    });

    checkout.open();
  });

  const result = await api("/verify-invoice-unlock-payment", {
    razorpay_order_id: payment.razorpay_order_id,
    razorpay_payment_id: payment.razorpay_payment_id,
    razorpay_signature: payment.razorpay_signature
  });

  if (!result.success) throw new Error("Payment verification failed.");
  return result;
}

// Professional payment screen
export function showInvoicePaymentScreen(invoiceId, invoiceNo, onUnlocked) {
  document.getElementById("noddesk-payment-overlay")?.remove();

  const overlay = document.createElement("div");
  overlay.id = "noddesk-payment-overlay";

  overlay.innerHTML = `
    <div class="nd-payment-card" role="dialog" aria-modal="true"
         aria-labelledby="nd-payment-title">
      <button class="nd-payment-close" type="button" aria-label="Close">×</button>
      <div class="nd-payment-icon">🔒</div>
      <h2 id="nd-payment-title">Invoice quota exhausted</h2>
      <p class="nd-payment-description">
        Your subscription's included invoice quota has been used.
        This invoice is saved, but PDF download and sharing require a one-time unlock.
      </p>
      <div class="nd-payment-amount">₹29</div>
      <p class="nd-payment-caption">One-time payment for this invoice</p>
      <div class="nd-payment-details">
        <div><span>Invoice number</span><strong>${escapeText(invoiceNo || "Current invoice")}</strong></div>
        <div><span>Unlock charge</span><strong>₹29</strong></div>
      </div>
      <p class="nd-payment-note">✓ Pay once. This invoice stays unlocked permanently.</p>
      <div class="nd-payment-error" role="alert"></div>
      <button class="nd-payment-pay" type="button">Pay ₹29 & Unlock Invoice</button>
      <small>Secure payment powered by Razorpay</small>
    </div>`;

  const style = document.createElement("style");
  style.id = "nd-payment-styles";
  style.textContent = `
    #noddesk-payment-overlay {
      position:fixed; inset:0; z-index:99999; display:grid;
      place-items:center; padding:18px; background:rgba(10,14,30,.68);
      backdrop-filter:blur(5px);
    }
    .nd-payment-card {
      position:relative; width:min(100%,420px); padding:28px 22px;
      border-radius:24px; background:var(--card,#fff); color:var(--text,#141a2e);
      box-shadow:0 24px 80px #0004; text-align:center;
      font-family:system-ui,Arial,sans-serif;
    }
    .nd-payment-close {
      position:absolute; right:14px; top:12px; min-height:36px;
      width:36px; padding:0; border-radius:50%; font-size:24px;
      background:var(--soft,#f5f6fb); color:var(--text,#141a2e);
    }
    .nd-payment-icon { font-size:32px; margin:8px 0 12px; }
    .nd-payment-card h2 { margin:0 0 10px; font-size:22px; }
    .nd-payment-description { color:var(--muted,#6f7890); line-height:1.6; font-size:14px; }
    .nd-payment-amount { font-size:42px; font-weight:800; margin-top:18px; }
    .nd-payment-caption { margin:0 0 18px; color:var(--muted,#6f7890); font-size:13px; }
    .nd-payment-details { text-align:left; border-block:1px solid var(--line,#e3e6f0); padding:14px 0; }
    .nd-payment-details div { display:flex; justify-content:space-between; gap:12px; margin:7px 0; font-size:13px; }
    .nd-payment-details span { color:var(--muted,#6f7890); }
    .nd-payment-note { color:#08785b; font-size:13px; margin:16px 0; }
    .nd-payment-pay { width:100%; background:#4438d0; color:white; border-radius:13px; margin:8px 0 12px; }
    .nd-payment-pay:disabled { opacity:.6; }
    .nd-payment-card small { color:var(--muted,#6f7890); }
    .nd-payment-error { color:#c62828; font-size:13px; min-height:18px; }
  `;

  if (!document.getElementById("nd-payment-styles")) {
    document.head.appendChild(style);
  }

  document.body.appendChild(overlay);

  const close = () => overlay.remove();
  overlay.querySelector(".nd-payment-close").onclick = close;
  overlay.addEventListener("click", e => {
    if (e.target === overlay) close();
  });

  const payButton = overlay.querySelector(".nd-payment-pay");
  const errorBox = overlay.querySelector(".nd-payment-error");

  payButton.onclick = async () => {
    payButton.disabled = true;
    payButton.textContent = "Opening secure payment…";
    errorBox.textContent = "";

    try {
      await unlockInvoice(invoiceId);
      close();
      if (typeof onUnlocked === "function") await onUnlocked();
    } catch (error) {
      errorBox.textContent = error.message || "Payment could not be completed.";
      payButton.disabled = false;
      payButton.textContent = "Try Payment Again";
    }
  };

  return close;
}

function escapeText(value) {
  return String(value).replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;",
    '"': "&quot;", "'": "&#39;"
  })[ch]);
}

window.NodDeskInvoiceAccess = {
  registerInvoice,
  getInvoiceStatus,
  migrateLegacyInvoices,
  unlockInvoice,
  showInvoicePaymentScreen
};
