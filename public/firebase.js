import { initializeApp } from "https://www.gstatic.com/firebasejs/12.6.0/firebase-app.js";
import {
  getAuth,
  setPersistence,
  browserLocalPersistence
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js";

import {
  getFirestore
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyBw3Iwax1VNCWiGMLTauYH6RXBvFoxXSgE",
  authDomain: "nodbilling.firebaseapp.com",
  projectId: "nodbilling",
  storageBucket: "nodbilling.firebasestorage.app",
  messagingSenderId: "560042945972",
  appId: "1:560042945972:web:2cb5ea747bc70ead7b96e1",
  measurementId: "G-M2XMW7X2ND"
};

const app = initializeApp(firebaseConfig);

export const auth = getAuth(app);
export const db = getFirestore(app);

export const authReady = setPersistence(
  auth,
  browserLocalPersistence
);