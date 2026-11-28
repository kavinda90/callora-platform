# CAL-027 — Resend webhooks: Svix verification

needs-approval: no · type: compliance · owner: backend-dev · services: notification

## Spec

**Problem.** Resend sends webhooks through Svix: headers `svix-id`, `svix-timestamp` and `svix-signature`, where the signature is
`v1,<base64 HMAC-SHA256(key, "${id}.${timestamp}.${rawBody}")>` and `key = base64decode(secret without "whsec_")`.
Both Resend routes in notification-service expect a hex HMAC of the body instead
(`routes/resendWebhook.ts:19`, `routes/coldEmailInbound.ts:29`), so every real delivery gets a 400. Bounces and complaints
are never suppressed and cold-email replies are never recorded (CAL-006 security review, finding 1). Once signatures verify,
more bugs on the same path go live:
- `resendWebhook.ts:37` reads the secret with `getServiceSecretSync`. The default `db` secrets backend (and `aws`) can't serve
  sync reads for non-bootstrap secrets (`shared/src/secrets/db.ts:38-48`), so today the route returns 500 before it even checks a signature.
- Real payloads have no top-level `id`, so `resendWebhook.ts:62` uses `data.email_id` as the idempotency key. A bounce or
  complaint that arrives after `email.delivered` for the same email is skipped as "already processed".
- Global suppressions (`resendWebhook.ts:95` when no EmailLog matches, and `:111` for every complaint) pass `organizationId: null`
  into a compound-unique `where`. Prisma rejects this with a validation error, so the handler returns 500 and nothing is suppressed.
- `coldEmailInbound.ts` has no idempotency, so each Svix retry would create another `ColdReply` and increment `totalReplied` again.

**Acceptance criteria**
1. Both `POST /api/email/webhook/resend` and `POST /api/cold-email/inbound/resend` accept a delivery only if `svix-id`,
   `svix-timestamp` and `svix-signature` are present, the timestamp is within 300 s of server time (past or future), and at least
   one `v1,` entry in the space-delimited signature list matches. Otherwise they return 400 and write nothing.
2. The Svix docs test vector verifies (secret `whsec_plJ3nmyCDGBKInavdOK15jsl`, id `msg_loFOjxBNrRLzqYUf`, ts `1731705121`,
   body `{"event_type":"ping","data":{"success":true}}`, signature `v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=`).
3. The legacy `resend-signature` / `x-resend-signature` hex scheme is removed. A hex-HMAC-only request gets 400.
4. Fail closed on configuration: a missing secret, a secret without the `whsec_` prefix, or a secret whose key part isn't valid
   base64 (or decodes to fewer than 16 bytes) returns 500. Nothing is verified or processed. The secret is never logged or returned.
5. Secrets come from async `getServiceSecret()` (works on the env, db and aws backends).
6. Idempotency is keyed on `svix-id`, with a per-route prefix (`email:` / `inbound:`) in the existing `ResendWebhookEvent` table.
   A retried message is acknowledged with 200 and not processed again. Different events for the same email (delivered, then bounced)
   are each processed.
7. A complaint, or a bounce with no matching EmailLog, writes a global (`organizationId: null`) suppression without error.
   Org-scoped suppressions behave as before.
8. The inbound route ignores (200, marked processed) any event type other than `email.received`, extracts the address from a
   `Name <addr>` `from`, and creates at most one `ColdReply` per `svix-id`.
9. notification-service exports one helper, `mountResendWebhooks(app)`, that mounts both raw-body routes. `createApp()` uses it.
10. No schema change and no new dependency.

**Out of scope (recorded as follow-ups below)**
- **Production routing.** CAL-027 on its own does **not** make real Resend deliveries work in the compact production deploy.
  The edge and io bundles destroy or drop the raw body (follow-up F1). Fixing that needs a devops/bundle change.
- Fetching inbound email body and headers from the Resend API. `email.received` carries metadata only (F2).
- Inbound reply attribution across tenants (F3).
- Changing what gets suppressed (`email.delivery_delayed`, transient bounces) (F4). This needs a human decision. Current behaviour is kept.
- The same null-org upsert bug in `emailCompliance.ts:41` (F5), and `isSuppressed(email, null)` matching every org (F6).

## Technical plan

### Approach
Add a small `node:crypto` Svix verifier in `services/notification-service/src/lib/svixVerify.ts` and use it in both routes.
Remove the old `verifySignature` functions and the legacy headers. Keep the current idempotency pattern (`findUnique` → skip if `processedAt`
→ `upsert` → process → set `processedAt`, `resendWebhook.ts:66-74,273-276`). Change only the key: `email:${svixId}` / `inbound:${svixId}`.
The prefix is needed because Svix sends the same message id to every endpoint subscribed to that event. Without it, a mis-subscribed
endpoint could mark the other route's event as processed. A new `lib/suppression.ts` helper writes suppressions. It uses the compound
`upsert` when the org is known, and `findFirst({ email, organizationId: null })` followed by `update` by id or `create` for global rows. This avoids a schema change.
Raw-body mounting stays as in `app.ts:20-32` (the same pattern billing-service uses for Stripe). It is moved into one exported
`mountResendWebhooks(app)` so the bundle follow-up (F1) is a one-line change in io.

**Decisions**
- **node:crypto, not an SDK.** `svix` is only a transitive dependency of `resend`. Importing it would be an undeclared (phantom) dependency.
  `resend`'s `webhooks.verify()` needs a `Resend` instance, and the constructor throws without an API key, falling back to
  `process.env.RESEND_API_KEY` (`node_modules/resend/dist/index.cjs:1085-1087`). That conflicts with rule 2.
  The scheme is about 40 lines, and the docs test vector pins it (checked with `node:crypto` while writing this plan).
- **Tolerance 300 s both directions.** Same as `standardwebhooks` (`WEBHOOK_TOLERANCE_IN_SECONDS = 5*60`) and the backlog's 5 minutes.
- **HMAC over bytes.** Compute HMAC over `Buffer.concat([Buffer.from(`${id}.${ts}.`), rawBody])`, not a decoded string, so the check
  is byte-exact. Compare each `v1,` entry by decoding it from base64, skipping it unless it is 32 bytes, then `crypto.timingSafeEqual`.
  Entries with other versions are ignored. Header values that are arrays are treated as missing.
- **Fail closed on a bad secret** with a 500 (it is our misconfiguration, and Svix retries non-2xx, so nothing is lost once it is fixed).
  The key must match `^whsec_[A-Za-z0-9+/]+={0,2}$`, round-trip through base64, and be ≥ 16 bytes (the docs vector key is 18 bytes).
- **Legacy hex removed entirely.** Resend has never sent it. Keeping it would leave a second path with no timestamp or replay protection.
- **Async secrets.** Use `await getServiceSecret(...)` in both routes. `getServiceSecretSync` only works on the env backend.

**Helper contract** (qa writes unit tests against this, so both roles can start at once):
```ts
// services/notification-service/src/lib/svixVerify.ts
export class SvixSecretError extends Error {}
export function decodeSvixSecret(secret: string): Buffer; // throws SvixSecretError
export type SvixVerifyResult =
  | { ok: true; id: string; timestamp: number }
  | { ok: false; reason: "missing_headers" | "bad_timestamp" | "timestamp_out_of_window" | "bad_signature" };
export function verifySvixSignature(input: {
  rawBody: Buffer;
  headers: import("node:http").IncomingHttpHeaders;
  key: Buffer;
  nowSeconds?: number;        // default Math.floor(Date.now()/1000)
  toleranceSeconds?: number;  // default 300
}): SvixVerifyResult;

// services/notification-service/src/lib/suppression.ts
export async function upsertSuppression(args: {
  email: string; organizationId: string | null; reason: string; source: string;
}): Promise<void>; // lower-cases email
```

### Changes by owner

**backend-dev — notification-service** (may touch only these. Must **not** edit existing tests, so `src/__tests__/resendWebhook.test.ts` going red is expected)
- [ ] `services/notification-service/src/lib/svixVerify.ts` (new): implement the contract above.
- [ ] `services/notification-service/src/lib/suppression.ts` (new): `upsertSuppression`.
- [ ] `services/notification-service/src/routes/resendWebhook.ts`:
  - Use async `getServiceSecret`, then `decodeSvixSecret`, then `verifySvixSignature`. Response codes: 500 on secret errors, 400 on any verification failure, then JSON parse.
  - Idempotency key `email:${svixId}`. Delete the `event.id || data.id || data.email_id` fallback and the `missing_event_id` branch.
  - Recipient: the matched `emailLog.recipient` when it was found by `providerMessageId`. Otherwise the first entry of `data.to`
    (string or string[]), lower-cased.
  - Replace both `emailSuppression.upsert` calls (`:94`, `:110`) with `upsertSuppression`. Keep the existing reasons and the
    current which-events-suppress logic, including `email.delivery_delayed` (F4).
  - Replace `any` on the touched lines with `unknown` plus narrowing where practical. Don't refactor the cold/legacy send blocks.
- [ ] `services/notification-service/src/routes/coldEmailInbound.ts`:
  - Use the same verification with `RESEND_INBOUND_SECRET` (already allow-listed in `config.ts:24`).
  - Idempotency key `inbound:${svixId}` in `ResendWebhookEvent`, using the same pattern. Set `processedAt` after the queue add, on the
    unmatched-recipient 200, and on the ignored-type 200.
  - `event.type !== "email.received"` → 200 `{ received: true, ignored: true }`.
  - `fromEmail`: take the `<addr>` part if present, then lower-case it. Remove the unused `toEmail`.
  - Leave the header and body parsing as is: it is harmless when the fields are absent (F2).
  - **AC 8 must hold on partial failure** (a retry after a crash or queue error, before `processedAt` is set):
    - Give the reply a deterministic id: `ColdReply.id = "inbound:<svix-id>"`.
    - Create the reply, pause the recipient and increment `totalReplied` in one `prisma.$transaction`.
    - If a reply with that id already exists, skip those writes; still do the queue add (same `jobId`) and set `processedAt`.
    - Wrap processing in `try/catch` and return a generic 500 (no `err.message`), so Svix retries and the rejection isn't unhandled.
- [ ] Amendment after the first backend pass. BullMQ rejects custom job ids containing `:` unless they split into exactly 3
  parts, so the old `classify:<cuid>` never queued and this item is what first sends inbound replies to Gemini, with no
  quota or spend-cap check (rule 4).
  - `routes/coldEmailInbound.ts`: use a job id with no `:` (`classify-` + reply id with `:` replaced by `-`).
  - `lib/coldEmailAi.ts`: `classifyReply` returns `{ classification: "OTHER", summary: "" }` without calling Gemini when the body
    is empty or whitespace. Real `email.received` payloads have no body (F2), so real deliveries add no Gemini spend. The job is
    still queued, so the worker's stop-on-reply propagation runs.
  - The quota + spend-cap guard itself is not built here. It must land before or with F2 (follow-up F7).
- [ ] `services/notification-service/src/app.ts`: rename `mountResendWebhook` to `mountResendWebhooks`. It mounts
  `/api/email` → `resendWebhookRouter` and `/api/cold-email/inbound` → `coldEmailInboundRouter`. `createApp()` calls it before
  `express.json()`. Update the comment. Nothing outside `app.ts` imports the old name (checked with grep).
- [ ] No changes to `package.json`, `config.ts`, `shared/**` or bundles.
- [ ] `npx tsc -p services/notification-service --noEmit` clean.

**qa** (after backend-dev). May touch `services/notification-service/src/__tests__/**`.
- [ ] Rewrite `__tests__/resendWebhook.test.ts` to Svix signing. Mock `getServiceSecret` (async) instead of `getServiceSecretSync`.
  Change the `it.fails` to `it`.
- [ ] New `__tests__/svixVerify.test.ts` and `__tests__/coldEmailInbound.test.ts` (mock `../lib/queue.js`).
- Cases: see *Tests required*.

**security-reviewer**: `docs/reviews/CAL-027-security.md`.

### Schema
None. This reuses `ResendWebhookEvent` (`id String @id`, free-form, so prefixed keys fit) and `EmailSuppression` as they are.
Postgres treats NULLs as distinct in `@@unique([email, organizationId])`, so two concurrent global writes could create two rows for
one address. That is harmless: every reader uses `findFirst`/`findMany`.

### Cross-cutting checks
- **Webhook signatures + idempotency:** the core of this item (AC 1–6, 8).
- **`getSecret()`:** both secrets go through async `getServiceSecret` (writes `KeyAccessLog`). They are never logged or echoed.
  Error bodies name the variable only (`"RESEND_WEBHOOK_SECRET not set"`), as they do today.
- **Tenant scoping:** webhooks have no JWT. The org is taken from our own rows (`EmailLog`, `ColdSend`, `ColdRecipient`), never from
  the payload. The global-suppression path must filter `organizationId: null` explicitly (not `undefined`) so it can't update another org's row.
  The existing inbound cross-tenant risk is F3.
- **DNC/consent (email suppression):** this is a compliance fix. Suppression only gets stronger (it now actually happens). Nothing is weakened.
- **Quota/spend cap:** the inbound route now really enqueues classification (see the amendment above). Empty bodies never reach
  Gemini. `classifyReply` and `generateOpener` still have no pre-call quota or spend-cap check (F7).
- **Audit log:** n/a (not a platform mutation).
- **shared/:** untouched.

### Tests required (qa)
`svixVerify.test.ts` (pure, no clock mocking: pass `nowSeconds`)
1. The Svix docs test vector verifies with `nowSeconds: 1731705121`.
2. Multi-signature header `"v1,AAAA v1,<valid>"` is accepted. `"v2,<valid digest>"` is rejected.
3. Flipping one byte of the body, the id or the timestamp → `bad_signature`.
4. ts = now−301 and now+301 → `timestamp_out_of_window`. now−299 and now+299 → ok. ts `"abc"` / `"12.5"` → `bad_timestamp`.
5. Each of the 3 headers missing, or given as an array → `missing_headers`.
6. Malformed entries (`"v1"`, `"v1,"`, non-base64, wrong length) → `bad_signature`, no throw.
7. `decodeSvixSecret`: missing `whsec_` prefix, `whsec_`, `whsec_!!!!`, and a key under 16 bytes each throw `SvixSecretError`.
   The docs secret decodes to 18 bytes.

`resendWebhook.test.ts` (use real payload shape: no top-level `id`, `to: ["Gone@Example.test"]`, `data.email_id`)
8. Flipped `it.fails`: a genuine Svix bounce → 200 and the recipient is suppressed (lower-cased) for `org-1`.
9. No headers → 400. Wrong key → 400. A valid signature over a timestamp 10 min old → 400. In all three, `resendWebhookEvent.upsert`
   and suppression writes are not called.
10. Legacy `resend-signature` hex only → 400.
11. `getServiceSecret` rejects → 500. The secret is `"plainsecret"` (no prefix) → 500. Nothing is processed in either case.
12. Idempotency: `findUnique` is called with `{ where: { id: "email:<svix-id>" } }`. An already-processed key → 200 `idempotent: true`, no suppression.
13. Regression for the email_id key: `email.delivered` then `email.bounced` for the same `email_id` with different svix-ids → the second one suppresses.
14. Complaint with no EmailLog → 200. `emailSuppression.findFirst` is called with `organizationId: null` and then `create` with `organizationId: null`.
    When a global row exists, `update` is called with `where: { id }`. Assert that **no** `emailSuppression.upsert` call has
    `where.email_organizationId.organizationId === null` (the mock can't reproduce Prisma's validation error).
15. Cross-tenant negative: with EmailLog org `org-1`, the bounce upsert uses `{ email, organizationId: "org-1" }`. A payload with
    `organizationId: "org-2"` (or any org field) has no effect.

`coldEmailInbound.test.ts`
16. A valid `email.received` with `from: "Jane <Jane@Prospect.test>"` and a matching recipient → one `coldReply.create` with
    `fromEmail: "jane@prospect.test"` and `organizationId` from the recipient row. Queue `add` is called with `jobId: "classify:<id>"`.
17. A retry with the same svix-id (processed) → 200, no `coldReply.create`, no `totalReplied` increment, no queue add.
18. The key is `inbound:<svix-id>`: the same svix-id already processed under `email:` does not block it.
19. Type `email.delivered` → 200 ignored, no `ColdReply`.
20. Bad signature, stale timestamp, missing headers → 400, nothing written. Secret missing → 500.
21. Unmatched sender → 200 `matched: false`, and the event is marked processed.

Partial failure (`coldEmailInbound.test.ts`)
23. The queue add rejects on the first attempt → 500, event not marked processed. The retry (same svix-id, reply now exists) → 200,
    no second `coldReply.create` or `totalReplied` increment, queue add repeated, event marked processed.

Cost guard and job id
24. The inbound queue `jobId` is `classify-inbound-<svix-id>` and contains no `:` (this replaces the `classify:<id>` in case 16).
25. `classifyReply("")` and `classifyReply("  \n")` return `OTHER` and call neither Gemini nor `meterAndCharge`. A non-empty body
    still calls Gemini.

`app` mount regression (either file)
22. An Express app that calls `mountResendWebhooks(app)` and then `app.use(express.json())` (the io-bundle order after F1) verifies
    a signed delivery on **both** paths. This proves the raw body survives.

### Risks & rollback
- **Production still doesn't receive deliveries until F1 ships.** State this in the PR description.
- **Order of follow-ups:** F3 (cross-tenant reply matching) must land before or with F1, which is what exposes the inbound route in production.
- **Wrong secret format in prod:** both routes return 500. Svix retries with backoff, and after repeated failures Resend may disable the
  endpoint. Runbook note in F1. The operator must paste the `whsec_…` value from the Resend dashboard, which is a different value for each endpoint.
- **Suppression becomes live:** once deliveries verify, `email.delivery_delayed` permanently suppresses addresses as BOUNCED (F4). This is over-suppression,
  not a legal risk, but it will hurt deliverability metrics and lose leads.
- **Concurrent retry race:** a retry that arrives while the first attempt is still processing can double-process (this is the existing pattern). Low
  likelihood, because Svix waits for the response or its timeout.
- **Rollback:** revert the PR. There is no schema or data migration. `ResendWebhookEvent` rows with prefixed keys can stay.

### Order
1. backend-dev (single task) and qa's `svixVerify.test.ts` can run in parallel against the contract above.
2. qa then rewrites `resendWebhook.test.ts` and adds `coldEmailInbound.test.ts` + mount test once backend-dev is done.
3. security-reviewer → PR (human merges).

### Proposed follow-ups (for the product-owner to file)
- **F1 (devops, High) — Raw-body routing for the Resend webhooks in the compact bundles.**
  - `bundles/io/src/index.ts:59` runs `express.json()` before `app.use(createNotificationApp())` (`:69`). Svix sends `application/json`,
    so the body gets parsed, `express.raw` inside the routers is skipped, and both routes return 400 `invalid_body`.
    Fix: call `mountResendWebhooks(app)` next to `mountStripeWebhook` (`:55-56`).
  - `bundles/edge/src/index.ts:214` mounts `createAuthApp()` at `/`. Its global `express.json()` (`services/auth-service/src/app.ts:21`)
    parses every request. `/api/email` is then proxied with `fixRequestBody` (`:266`, `:316`), which re-serialises the body, so the signature breaks.
    `/api/cold-email/inbound` has no edge route at all, so it gets a 404.
  - The edge fix: add raw proxies for `/api/email/webhook/resend` and `/api/cold-email/inbound/resend` next to the Stripe one (`:199-206`),
    before `:214`. Mirror `services/api-gateway/src/index.ts:148-164`, which already does this correctly for the dev stack.
    Also keep them off `authLimiter`, which runs on every edge request.
  - Add a runbook note on the `whsec_` secrets.
- **F2 (backend-dev, Medium) — Fetch inbound email content.** `email.received` has no html, text or headers. Fetch them by `email_id` from the
  Resend receiving API, so `In-Reply-To` threading and Gemini classification have input. Until then, matching falls back to sender address and `bodyText` is empty.
- **F3 (backend-dev, High, security) — Scope inbound reply matching to a tenant.** `coldEmailInbound.ts:143-150` matches
  `ColdRecipient` by `fromEmail` across **all** orgs. A prospect in two tenants' sequences has their reply (and its body, once F2 lands)
  attached to whichever org was updated most recently. Resolve the org from the `to` mailbox (`ColdEmailSender`) first.
- **F4 (product-owner + human, compliance decision) — Suppression policy.** `resendWebhook.ts:92` suppresses on `email.delivery_delayed`
  and ignores `data.bounce.type` (Permanent / Transient / Undetermined). Proposed: suppress only on Permanent bounces and complaints.
- **F5 (backend-dev, Medium) — `emailCompliance.ts:41` null-org upsert.** One-click unsubscribe without `orgId` hits the same Prisma validation
  error. Switch it to `upsertSuppression`.
- **F6 (backend-dev, Medium) — `lib/email.ts:64` `isSuppressed(email, null)`.** `organizationId: undefined` drops the filter, so it matches any org's suppression.
  This is over-suppression, not a leak, but it is wrong.
- **F7 (backend-dev, High, cost) — Quota + spend cap before Gemini in notification-service.** `lib/coldEmailAi.ts` calls
  `meterAndCharge` only after the call, for both `classifyReply` and `generateOpener`. Needed before or with F2.
- **F8 (backend-dev, High, bug) — BullMQ job ids with `:`.** `lib/webhookEmit.ts:47` (`delivery:<id>`) and
  `routes/emailMarketing.ts:261`, `:297`, `:1047` use 2-part ids, which BullMQ rejects. Tenant email webhooks are never queued;
  campaign dispatch is affected the same way.
- **F9 (backend-dev + human, High) — Org attribution for outbound suppressions.** Cold-send workers write no `EmailLog`, so
  `resendWebhook.ts` scopes a cold-send bounce globally, or to whichever org last logged that address (possibly another tenant,
  leaving the sender without a suppression). Derive the org from `ColdSend`/`EmailSend` by `providerMessageId`. Decide with F4.
- **F10 (backend-dev, Medium) — Cold-send branch is not retry-safe.** `resendWebhook.ts` commits `coldSend.bouncedAt` /
  `complainedAt` before the sequence, recipient and domain writes, so a retry after a failure skips them. Use one transaction.

**Required order** (security review): F3, F9, F10 and an F4 decision before F1; F9 before F8; F7 before F2.

## Log
- 2026-11-28 architect: spec + technical plan written (no product-owner pass; spec drafted by architect at orchestrator request)
- 2026-11-28 orchestrator: added inbound partial-failure handling (test 23) and the F3-before-F1 ordering note
- 2026-11-28 backend-dev: Svix verification, svix-id idempotency, null-org suppression fix and retry-safe inbound handling in notification-service; resendWebhook.test.ts has 4 expected failures pending qa rewrite (791219d)
- 2026-11-28 backend-dev: applied amendment: colon-free inbound jobId and empty-body early return in classifyReply; same 4 resendWebhook.test.ts failures pending qa (bc72fe1)
- 2026-11-28 qa: tests for cases 1-25 (resendWebhook rewritten to Svix; svixVerify, coldEmailInbound, coldReplyCost, resendMount added), 175 notification tests and test:all pass, 51/51 mutations caught; it.fails pin F3, F9 and a new cold-send partial-failure retry bug (a9af5a4)
- 2026-11-28 security-reviewer: PASS WITH NOTES — Svix verification correct, prod unreachable until F1; F3, F9 and the cold-send retry fix must land before F1, F9 before F8, F7 before F2, F4 decision before F1 (docs/reviews/CAL-027-security.md)
