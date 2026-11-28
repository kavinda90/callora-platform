# CAL-006 — security review

Branch `cal-006-webhook-tests` vs `cal-019-no-fallback-secrets` (stacked). Reviewer: security-reviewer · 2026-11-28

**Verdict:** PASS

## The diff
Test files in billing, calling, notification and crm services; crm-service vitest config + `test` script; docs.
No production code. Test secrets are local literals. Mutation check: disabling each verifier (4), the Resend
idempotency check and the GHL `status: "ACTIVE"` filter each fails at least one test.

## Findings in existing code

### 1. High — Resend webhooks can never verify (CAL-027)
`notification-service/src/routes/resendWebhook.ts:19` and `coldEmailInbound.ts:36` compute
`hex(HMAC-SHA256(secret, body))`. Resend delivers via Svix: `svix-signature: v1,<base64(HMAC-SHA256(key, id.timestamp.body))>`
with `key = base64decode(secret without "whsec_")`, plus a 5-minute timestamp window.
**Impact:** every real delivery gets 400 → bounces/complaints are never suppressed, so Callora keeps emailing dead and
complaining addresses (sender reputation; CASL/CAN-SPAM risk), and cold-email reply detection never fires.
**Fix:** implement Svix verification (or use the `resend`/`svix` SDK), enforce the timestamp window, dedupe on `svix-id`.

### 2. High — GHL webhooks can never verify (CAL-028)
`crm-service/src/routes/ghlPublic.ts:77` expects a shared-secret HMAC. GHL signs with its private key: Ed25519 in
`X-GHL-Signature`; the legacy RSA `X-WH-Signature` was retired on 2026-09-01. **Impact:** inbound contact /
opportunity / message sync is dead. **Fix:** verify `X-GHL-Signature` with GHL's published Ed25519 public key
(`crypto.verify(null, body, key, sig)`); drop the shared-secret path.

### 3. Medium — Stripe webhook not idempotent, no ordering guard (CAL-026)
`billing-service/src/routes/billing.ts:323` processes every verified delivery. `StripeWebhookEvent` exists
(`shared/src/prisma/schema.prisma:561`) but is never written. Stripe retries and doesn't guarantee order, so an old
`customer.subscription.updated` (e.g. `past_due`) redelivered after recovery flips the org back. **Fix:** insert
`event.id` into `StripeWebhookEvent` and skip if present; for subscription events, ignore ones older than the last
applied `event.created`.

### 4. Low — Vapi verification depends on undocumented dashboard config (CAL-029)
Works only with a Vapi HMAC credential set to header `x-vapi-signature`, hex, payload = body, no timestamp. Nothing in
the runbook says so, and without a timestamp a captured delivery can be replayed (mitigated by upsert-by-`vapiCallId`
and the per-call BullMQ job id, both tested). **Fix:** document; consider `{timestamp}.{body}` with a window.

## Summary
Safe to merge (after #5). The two high findings mean Resend and GHL webhooks are non-functional with real providers —
worth fixing before launch, and the `it.fails` tests here will flip when they are.
