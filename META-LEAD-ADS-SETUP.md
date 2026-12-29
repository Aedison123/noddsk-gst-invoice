# QKBILL Central Meta Lead Ads Integration

QKBILL uses one Meta Developer App owned by NodDesk. Customers do not create Meta apps, configure Render, or supply App Secrets. Each customer signs into Facebook from CRM and authorizes their own Pages/forms.

## Deploy
1. Push the updated `functions/server.js` to the repository connected to the existing Render service.
2. Deploy the latest commit to the existing Render service. Do not create a second service or change Razorpay environment variables.
3. Keep existing `FIREBASE_SERVICE_ACCOUNT`, `RAZORPAY_KEY_ID`, and `RAZORPAY_KEY_SECRET` unchanged.

## One-time NodDesk Meta App setup
Set these variables on the existing Render service:
- `META_APP_ID`
- `META_APP_SECRET` (secret; never expose in browser)
- `META_REDIRECT_URI=https://noddsk-gst-payment-api.onrender.com/api/meta/callback`
- `META_WEBHOOK_VERIFY_TOKEN` (long random value)
- `META_TOKEN_ENCRYPTION_KEY` (64 hexadecimal characters / 32 random bytes)
- `META_GRAPH_VERSION` (currently supported version confirmed in Meta changelog)

Generate encryption key:
```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

In Meta App settings register the exact OAuth redirect URI. Configure Webhooks for object `Page`, field `leadgen`:
- Callback: `https://noddsk-gst-payment-api.onrender.com/api/meta/webhook`
- Verify token: same value as `META_WEBHOOK_VERIFY_TOKEN`

Request/review the permissions needed for the use case, including `pages_show_list`, `pages_read_engagement`, `pages_manage_metadata`, and `leads_retrieval`. Meta may require Business Verification, App Review, and Advanced Access before customers outside app roles can connect. Verify current requirements in Meta documentation.

## Customer flow
1. Customer opens QKBILL CRM → Lead Integrations → Connect Meta.
2. Customer signs into Facebook and grants requested permissions.
3. QKBILL lists Pages and associated Instagram business accounts available through those Pages.
4. Customer selects Pages and Lead Forms, then saves.
5. QKBILL subscribes the central app to Page `leadgen` webhooks and imports new leads into that customer's `shops/{shopId}/leads` collection.

Customers never enter Meta App credentials, Render settings, or encryption keys.

## Security
- OAuth state is random, one-use, expires after 10 minutes, and stores UID + workspace ID.
- Page tokens are encrypted at rest using AES-256-GCM. Keep the key stable; rotation requires re-encrypting stored tokens.
- Webhooks are validated with `X-Hub-Signature-256` against the raw request body.
- Page/workspace mappings use a composite key, allowing a Page to be connected to multiple explicitly authorized workspaces without overwriting mappings.
- Meta lead IDs are used for idempotent lead creation.
- Keep service-account JSON and Meta secrets only in Render environment variables; never commit them.
- Instagram lead forms are available only where the associated Page/account and Meta API permissions support them.

## Production verification
1. Confirm deploy succeeded. `/api/meta/status` should return JSON (401 without a Firebase bearer token is expected; 404 is not).
2. OAuth with a Meta app-role test account.
3. Confirm Pages/forms load and select a test form.
4. Submit a test lead using Meta Lead Ads Testing Tool and verify it lands in the correct workspace.
5. Test two separate workspaces for tenant isolation and duplicate webhook delivery.
6. Test token encryption, signature validation, reconnect, and revoked permissions.

This source update does not create/approve the Meta app, configure Render, or prove live sync. NodDesk must complete the one-time setup and Meta review.
