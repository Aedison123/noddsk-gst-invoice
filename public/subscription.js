import { auth, db } from './firebase.js';
import { doc, getDoc } from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-firestore.js';

export async function requireActiveSubscription({redirect='subscription.html'}={}) {
  const user = auth.currentUser;
  if (!user) { location.replace('login.html'); return false; }
  try {
    const snap = await getDoc(doc(db, 'subscriptions', user.uid));
    const sub = snap.exists() ? snap.data() : null;
    const active = !!sub && sub.status === 'active' && sub.expiresAt &&
      (sub.expiresAt.toDate ? sub.expiresAt.toDate().getTime() : new Date(sub.expiresAt).getTime()) > Date.now();
    if (!active) {
      location.replace(`${redirect}?status=${sub?.status || 'inactive'}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error('Subscription check failed', e);
    alert('Subscription status could not be verified. Please check your internet connection and try again.');
    return false;
  }
}
