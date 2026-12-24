# NodDesk GST Invoice – updated project

## Included in this build
- Dashboard-first launch (`public/index.html` opens `dashboard.html`).
- Login/register flow retained; invoice page checks Firebase Authentication.
- Multi-entry invoice payments with purpose, amount, date, mode, reference and notes.
- Invoice preview includes payment breakdown, received amount and balance.
- PDF export and PDF-file sharing using the browser/Web Share file capability, with download fallback.
- Firestore security rules scaffold for user-owned invoices and admin-controlled plans/subscriptions.

## Important current limitations (do not treat these as completed SaaS features)
- Invoice records are still stored in browser/device `localStorage`; they are not synced to Firestore or shared between devices.
- Subscription plan management, trial expiry enforcement, manual admin activation UI, and Super Admin dashboard are not implemented in this client build.
- Admin authorization requires Firebase custom claims (`admin: true`) set securely by a trusted Admin SDK environment. Never grant admin from client-side code.
- PDF generation depends on the CDN scripts loaded by `invoice.html`; an internet connection is required. On browsers that do not support sharing files, the PDF downloads and must be attached manually in WhatsApp.
- Android native PDF sharing should be validated on a physical device. Browser/WebView support can vary by Android version.
- Firebase project config currently points to the existing `nodbilling` project. Confirm this is the intended Firebase project before deployment.

## Local web testing
1. Install Node.js LTS (use the version supported by your Firebase CLI).
2. Run `npm install` in the project root.
3. Run `npm run start` and open the local hosting URL.
4. Register/login with Firebase Authentication enabled for Email/Password.
5. Test an invoice with multiple payments, save, load from history, export PDF and share.

## Deploy
- Review `firestore.rules` before deploying.
- Deploy hosting and rules with Firebase CLI after confirming the Firebase project: `firebase deploy --only hosting,firestore:rules`.

## Android
After changing web files, run `npx cap sync android`, then build the debug APK in Android Studio or with `gradlew assembleDebug`. Test login, PDF export and share on a real Android device before production release.
