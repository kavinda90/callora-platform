# Client Onboarding Checklist — Callora

Status of each item required before we can confidently onboard a paying client.
Mark items `[x]` as they're completed. Items are ordered by criticality.

Last updated: 2026-05-20

---

## 🔴 Phase 1 — Showstoppers (block ANY paying customer)

These must be done before the next live customer attempt to sign up.

- [ ] **Stripe — create the 4 prices in dashboard**
  Open https://dashboard.stripe.com/products. Create one Product + Price per tier (FREE, STARTER, PRO, ENTERPRISE). Copy each `price_…` ID.

- [ ] **Stripe — webhook endpoint**
  Settings → Developers → Webhooks → Add endpoint:
    - URL: `https://coldcalling.redotglobal.agency/api/billing/webhook`
    - Events: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.payment_failed`, `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`, `refund.failed`, `charge.dispute.created`
  Copy the `whsec_…` signing secret.

- [ ] **Populate prod `/srv/callora/.env`**:
  ```
  STRIPE_SECRET_KEY=sk_live_...
  STRIPE_WEBHOOK_SECRET=whsec_...
  STRIPE_PRICE_FREE=price_...
  STRIPE_PRICE_STARTER=price_...
  STRIPE_PRICE_PRO=price_...
  STRIPE_PRICE_ENTERPRISE=price_...
  ```
  Then recreate the io bundle: `sudo docker compose -f docker-compose.compact.yml -f docker-compose.prod.yml up -d io`. (`restart` keeps the old environment and does not load `.env` changes.)

- [ ] **Seed Plan rows in the DB**
  On the server, with the two monthly prices from Stripe:
  `sudo docker exec callora-edge node services/platform-service/dist/seed/plans.js --starter price_... --pro price_...`
  Nobody can sign up before this. A plan that exists is left as it is; changing one needs the admin API (`PUT /api/platform/plans/:tier`).
  Then the admin's Plans page must show for Starter 150 lead searches, 10,000,000 AI tokens and 5,000 emails, and for Pro 750, 50,000,000 and
  25,000. "No limit" there means that only the spend cap protects our costs (CAL-261).
  Then check on the billing page of a test customer that Starter and Pro show the right prices: swapped ids aren't noticed.

- [ ] **Create the first admin**
  `sudo docker exec callora-edge node services/platform-service/dist/seed/admin.js you@example.com`
  It shows the password once: save it in your password manager. If it is lost, or the connection
  broke before it was shown, add `--reset-password`. Open admin sessions last up to 12 hours: if the password may be stolen, also
  change `PLATFORM_JWT_SECRET` and recreate `edge`.

- [x] `/billing/credits/{setup-intent,payment-method,topup}` exist (CAL-091). Onboarding still stops after paying until CAL-107 is done.

- [ ] **SMTP credentials for transactional email**
  Pick a provider (SES / SendGrid / Postmark). Set in `/srv/callora/.env`:
  ```
  SMTP_HOST=...
  SMTP_PORT=587
  SMTP_USER=...
  SMTP_PASS=...
  SMTP_FROM=hello@callora.com
  ```
  Without this: email verification, password reset, qualified-lead, dunning, weekly coaching — all fail silently.

- [ ] **`/api/status` aggregator route**
  Frontend status page calls it, edge bundle doesn't proxy it yet. Effort: ~20 min in `bundles/edge/src/index.ts`.

- [ ] **End-to-end signup smoke test**
  After all of the above: register a new account on prod → receive verify email → click link → finish onboarding (trial path) → land on dashboard.

---

## 🟡 Phase 2 — Important before public launch

- [ ] **Sentry**
  Create project at sentry.io → copy DSN → add `SENTRY_DSN` to `/srv/callora/.env` → deploy. It covers the backend and the signed-in pages of
  the website; a browser sends its report straight to Sentry, so Sentry sees that visitor's IP address. Name Sentry in the privacy policy first.
  With `docker-compose.tiny.yml` the website runs elsewhere: set `SENTRY_DSN` there too. `SENTRY_TRACES_SAMPLE_RATE` above 0 also sends timings.
  In Sentry's project settings, set a rate limit for the key, and switch on "Prevent Storing of IP Addresses".

- [ ] **Resend (cold email)**
  Sign up at resend.com → API key with **full access**: a key for sending only can't read replies or add sender domains.
  Set in `/srv/callora/.env`:
  ```
  RESEND_API_KEY=re_...
  RESEND_WEBHOOK_SECRET=...
  RESEND_INBOUND_SECRET=...
  COLD_EMAIL_ADMIN_TOKEN=<openssl rand -hex 32>
  COLD_EMAIL_TRACK_SECRET=<openssl rand -hex 32>
  ```
  For `COLD_EMAIL_TRACK_SECRET`, use a freshly generated value (`openssl rand -hex 32`), never a template placeholder. A placeholder is public in the repo, so anyone could forge tracking links and reply tokens. Apply it with `up -d io` as in step 7 below, not `restart`.
  Configure outbound webhook on Resend → `…/api/email/webhook/resend`.

  **Reply domain (CAL-032, D-006)** — makes replies attributable to the right tenant:
  1. In Resend, add the reply domain (a neutral, dedicated domain or subdomain, e.g. `replies.<yourdomain>`).
  2. Verify DKIM (and SPF) for it in Resend.
  3. Enable receiving for the domain in Resend and add the MX record Resend shows.
  4. Publish DMARC with `p=reject` for the domain.
  5. Set in `/srv/callora/.env` (key documented here; not in `.env.production.example`):
     ```
     COLD_EMAIL_REPLY_DOMAIN=replies.<yourdomain>
     ```
  6. Configure the inbound webhook → `…/api/cold-email/inbound/resend`, and put its `whsec_...` signing secret in `RESEND_INBOUND_SECRET`.
  7. Recreate the io bundle so it loads the new values: `sudo docker compose -f docker-compose.compact.yml -f docker-compose.prod.yml up -d io` (dev: `docker compose up -d notification-service`). `restart` does not load `.env` changes.

  Notes:
  - Unset `COLD_EMAIL_REPLY_DOMAIN` = today's Reply-To behaviour; inbound replies are then recorded as unmatched (not attributed to a tenant).
  - The domain is visible to prospects in Reply-To. Use a neutral dedicated domain, not one that exposes internal naming.
  - Reply tokens are signed with the tracking key (`COLD_EMAIL_TRACK_SECRET`, falling back to `NEXTAUTH_SECRET`). CAL-025 passes this dedicated key into the containers. Set it and deploy it **before** `COLD_EMAIL_REPLY_DOMAIN`. Setting or changing it later stops old tracking links and reply tokens from verifying.
  - Production delivery still depends on CAL-030.

- [ ] **Google Calendar OAuth**
  Google Cloud Console → new project → enable Calendar API → OAuth credentials with redirect URI `https://coldcalling.redotglobal.agency/api/calendar-oauth/callback`.
  Set in env:
  ```
  GOOGLE_CALENDAR_CLIENT_ID=...
  GOOGLE_CALENDAR_CLIENT_SECRET=...
  ```

- [ ] **Microsoft (Outlook) OAuth**
  Azure AD → App registration → redirect URI same as above → expose Calendars.Read + Calendars.ReadWrite.
  Set:
  ```
  MICROSOFT_OAUTH_CLIENT_ID=...
  MICROSOFT_OAUTH_CLIENT_SECRET=...
  MICROSOFT_OAUTH_TENANT_ID=common
  ```

- [ ] **GoHighLevel marketplace app**
  marketplace.gohighlevel.com → create app → OAuth + webhook permissions.
  Redirect URI: `…/api/ghl-oauth/callback`. Webhook URL: `…/api/ghl-webhook`.
  Subscribe to: ContactCreate/Update, OpportunityCreate/Update/StageUpdate, InboundMessage.
  Set:
  ```
  GHL_CLIENT_ID=...
  GHL_CLIENT_SECRET=...
  GHL_WEBHOOK_SECRET=...
  ```

- [ ] **Empty-state guidance**
  Dashboard / Campaigns / Leads pages currently show raw zeroes for new users. Add a "create your first campaign" CTA + brief explanation when counts are zero. Effort: ~1 hr.

- [ ] **Stripe-side smoke test**
  Trigger a test webhook from Stripe dashboard → confirm it lands in `/api/billing/webhook` (use Stripe CLI `stripe trigger payment_intent.succeeded`).

---

## 🟢 Phase 3 — Polish (can ship without)

- [ ] **Sandbox-mode toggle UI**
  New tenants default to sandbox; add an explicit toggle on `/settings` with a warning so they can flip to live without DB access.

- [ ] **Phone number panel on `/settings`**
  Show which Vapi number the org is using (trial shared pool vs dedicated).

- [ ] **Webhook delivery viewer**
  `/settings/webhooks/:id/deliveries` page to retry failed deliveries.

- [ ] **Tailwind config cleanup**
  Drop legacy `navy`, `horizon*`, `gray` palette aliases (leftover from Horizon UI). They're dead code now.

- [ ] **`<Sheet>` migration for ad-hoc modals**
  Confirmation modal + schedule-followup modal are still absolutely-positioned divs. Migrate to shadcn `<Sheet>` for proper a11y + animations.

---

## 📋 Per-client onboarding playbook (operator-facing)

Once Phase 1 is green, here's what we do for each NEW client:

1. Send them the signup link → they self-serve
2. They land on `/onboarding` after email verify
3. Trial path: instant access to sandbox dashboard with synthetic leads
4. Paid path: $25 credits via Stripe Checkout → AI caller config → Vapi number provisioning (~30s)
5. Onboarding checklist (in-app) walks them through:
   - Verify email ✓
   - Configure AI caller persona
   - Launch first campaign
   - Make first call
   - See first qualified lead
   - Invite team
   - Go live (flip sandbox off)
6. We follow up in week 1 to make sure provisioning succeeded + first call fired

---

## Verification (after Phase 1 is done)

Run the smoke test from a clean browser:

1. https://coldcalling.redotglobal.agency/register
2. Use a fresh email
3. Receive verify email within 30s
4. Click link → land on `/onboarding`
5. Pick **Trial** → should reach `/dashboard` in 2 clicks
6. Pick **Go Live** → Stripe Checkout → fill test card `4242 4242 4242 4242` → provision → dashboard
7. Create a test campaign → upload 1 lead → launch → confirm call fires (check Vapi dashboard for outbound call)
