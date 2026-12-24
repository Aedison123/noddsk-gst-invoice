
import { auth, db, authReady } from "./firebase.js";

import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updateProfile
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js";

import {
  doc,
  setDoc,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-firestore.js";

const form = document.getElementById("authForm");
const nameInput = document.getElementById("name");
const nameLabel = document.getElementById("nameLabel");
const emailInput = document.getElementById("email");
const passwordInput = document.getElementById("password");
const submitBtn = document.getElementById("submitBtn");
const switchMode = document.getElementById("switchMode");
const subtitle = document.getElementById("subtitle");
const message = document.getElementById("message");

let isRegister = false;

switchMode.addEventListener("click", () => {
  isRegister = !isRegister;

  nameInput.hidden = !isRegister;
  nameLabel.hidden = !isRegister;

  submitBtn.textContent = isRegister ? "Create Account" : "Login";
  subtitle.textContent = isRegister
    ? "Create your NodDesk account"
    : "Login to your account";

  switchMode.textContent = isRegister
    ? "Already have an account? Login"
    : "Don't have an account? Register";

  message.textContent = "";
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const email = emailInput.value.trim();
  const password = passwordInput.value;
  const name = nameInput.value.trim();

  if (isRegister && !name) {
    message.textContent = "Please enter your full name.";
    return;
  }

  submitBtn.disabled = true;
  message.textContent = "Please wait...";

  try {
    await authReady;

    if (isRegister) {
      const credential = await createUserWithEmailAndPassword(
        auth, email, password
      );

      await updateProfile(credential.user, {
        displayName: name
      });

      await setDoc(doc(db, "users", credential.user.uid), {
        name,
        email,
        role: "user",
        createdAt: serverTimestamp()
      });

    } else {
      await signInWithEmailAndPassword(auth, email, password);
    }

    window.location.href = "/dashboard.html";

  } catch (error) {
    console.error(error);
    message.textContent = error.message;

  } finally {
    submitBtn.disabled = false;
  }
});
