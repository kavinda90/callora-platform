# CAL-006 — webhook tests (Stripe, Vapi, Resend, GHL)

needs-approval: no · type: tech-debt · owner: qa · services: billing, calling, notification, crm

## Spec

**Problem.** Four public webhook endpoints change billing state, call records, suppression lists and CRM data.
None had tests for signature checks or redelivery handling.

**Acceptance criteria**
1. Each endpoint rejects missing, wrong-key and tampered signatures without touching data.
2. Valid deliveries do the documented work (activate subscription, upsert call log, suppress bounced address,
   route GHL events to the owning org only).
3. Redelivery behaviour is pinned down: idempotent where the code is idempotent, `it.fails` where it isn't.
4. Where the verifier doesn't match the provider's real signing scheme, an `it.fails` test signs the way the
   provider does, so the gap is visible and flips when fixed.

## Technical plan

Test-only. Same pattern as CAL-003: route modules mounted on a bare Express app, real HTTP, vendor modules mocked.
Stripe signatures come from the real `stripe` library (`webhooks.generateTestHeaderString`); Resend from a Svix-format
signer; GHL from a generated Ed25519 key pair. crm-service gets its first vitest config and `test` script.

Stacked on CAL-019 (PR #5), which adds notification-service's test setup — merge #5 first.

## Findings (logged, not fixed here)
- **CAL-027 (high):** Resend webhooks are Svix-signed (`svix-id`/`svix-timestamp`/`svix-signature`, base64 HMAC over
  `id.timestamp.body`, `whsec_` key). The verifier checks a hex HMAC of the body, so real deliveries are rejected:
  bounces and complaints never reach the suppression list. Same verifier in `coldEmailInbound.ts` (reply detection).
- **CAL-028 (high):** GHL signs webhooks with its private key (Ed25519 `X-GHL-Signature`; legacy RSA `X-WH-Signature`
  retired 2026-09-01). The verifier checks a shared-secret HMAC, so inbound GHL sync can't work.
- **CAL-026 (medium):** Stripe webhook isn't idempotent — `StripeWebhookEvent` exists but is unused — and has no
  ordering guard, so retried or out-of-order events reapply old state.
- **CAL-029 (low):** The Vapi verifier only works if the Vapi credential is configured exactly as hex HMAC of the body
  in `x-vapi-signature`, no timestamp. Undocumented; no replay window.

## Log
- 2026-11-28 product-owner: spec written
- 2026-11-28 architect: technical plan written
- 2026-11-28 qa: 32 tests (Stripe 7, Vapi 12, Resend 6, GHL 7) incl. 3 it.fails for real provider schemes / dedupe; 6/6 mutation checks caught
- 2026-11-28 security-reviewer: PASS — test-only; 4 findings logged as CAL-026…029
