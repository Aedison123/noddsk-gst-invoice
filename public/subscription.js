
import { auth, db, authReady } from "./firebase.js";

import {
  doc,
  getDoc
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-firestore.js";

const API_URL = "https://noddsk-gst-payment-api.onrender.com";

const message = document.getElementById("message");
const currentBox = document.getElementById("currentSubscription");
const payButtons = document.querySelectorAll(".payBtn");

let currentUser = null;

function showMessage(text, isError = false) {
  message.textContent = text;
  message.style.color = isError ? "#c0392b" : "#08785b";
}

function getDate(value) {
  if (!value) return null;
  if (value.toDate) return value.toDate();

  const date = new Date(value);
  return isNaN(date.getTime()) ? null : date;
}

async function loadSubscription() {
  const snapshot = await getDoc(
    doc(db, "subscriptions", currentUser.uid)
  );

  if (!snapshot.exists()) return;

  const data = snapshot.data();
  const expiry = getDate(data.endDate || data.expiresAt);

  if (
    data.status === "active" &&
    expiry &&
    expiry.getTime() > Date.now()
  ) {
    currentBox.style.display = "block";
    currentBox.textContent =
      `Your ${data.plan || ""} subscription is active until ${expiry.toLocaleDateString()}. You can renew anytime.`;
  }
}

async function createOrder(plan) {
  const token = await currentUser.getIdToken();

  const response = await fetch(`${API_URL}/create-order`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`
    },
    body: JSON.stringify({ plan })
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error || "Unable to create payment order.");
  }

  return data;
}

async function verifyPayment(paymentResponse) {
  const token = await currentUser.getIdToken();

  const response = await fetch(`${API_URL}/verify-payment`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`
    },
    body: JSON.stringify({
      razorpay_order_id: paymentResponse.razorpay_order_id,
      razorpay_payment_id: paymentResponse.razorpay_payment_id,
      razorpay_signature: paymentResponse.razorpay_signature
    })
  });

  const data = await response.json();

  if (!response.ok || !data.success) {
    throw new Error(data.error || "Payment verification failed.");
  }

  return data;
}

async function startPayment(plan) {
  if (!currentUser) {
    window.location.href = "/login.html";
    return;
  }

  payButtons.forEach(button => button.disabled = true);
  showMessage("Connecting to secure payment gateway...");

  try {
    const order = await createOrder(plan);

    const isNative =
      window.Capacitor?.isNativePlatform?.() === true;

    if (!isNative && !window.Razorpay) {
      throw new Error("Payment service could not load. Please refresh.");
    }

    const options = {
      key: order.keyId,
      amount: order.amount,
      currency: order.currency,
      name: "NodDesk Pvt Ltd",
      description: `NodDesk GST Invoice - ${plan} subscription`,
      order_id: order.orderId,

      prefill: {
        name: currentUser.displayName || "",
        email: currentUser.email || ""
      },

      theme: {
        color: "#08785b"
      },

      ...(isNative ? {
        callback_url: `${API_URL}/razorpay-callback`,
        redirect: true
      } : {
        handler: async function(paymentResponse) {
          showMessage("Payment received. Verifying...");

          try {
            await verifyPayment(paymentResponse);
            showMessage("Payment verified! Subscription activated.");

            setTimeout(() => {
              window.location.href = "/dashboard.html";
            }, 1500);

          } catch (error) {
            console.error(error);
            showMessage(
              "Payment received but verification failed. Payment ID: " +
              paymentResponse.razorpay_payment_id,
              true
            );
            payButtons.forEach(button => button.disabled = false);
          }
        }
      }),

      modal: {
        ondismiss: function() {
          showMessage("Payment window closed. You can try again.");
          payButtons.forEach(button => button.disabled = false);
        }
      }
    };

    const checkout = new Razorpay(options);

    checkout.on("payment.failed", function(response) {
      showMessage(
        response.error.description || "Payment failed. Please try again.",
        true
      );
      payButtons.forEach(button => button.disabled = false);
    });

    checkout.open();

  } catch (error) {
    console.error(error);
    showMessage(error.message || "Something went wrong.", true);
    payButtons.forEach(button => button.disabled = false);
  }
}

async function initialize() {
  await authReady;

  currentUser = auth.currentUser;

  if (!currentUser) {
    window.location.href = "/login.html";
    return;
  }

  try {
    await loadSubscription();
  } catch (error) {
    console.error("Subscription loading failed:", error);
    showMessage("Unable to load subscription details.", true);
  }

  payButtons.forEach(button => {
    button.addEventListener("click", () => {
      startPayment(button.dataset.plan);
    });
  });
}

initialize();
