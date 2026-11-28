# CAL-027 — security review

Branch `cal-027-resend-svix` vs `main` (commits c808668..3e3abfa). Reviewer: security-reviewer · 2026-11-28
Plan: `docs/plans/CAL-027-resend-svix.md`. Origin: `docs/reviews/CAL-006-security.md` #1.

**Verdict:** PASS WITH NOTES

This merge is safe because no production ingress reaches either route yet (F1, verified below). Findings 1 to 3 are
pre-existing code that this PR makes reachable for the first time. Each one **must block the F1 rollout**, not this merge.

## Verified independently
- `npx tsc -p services/notification-service --noEmit`: exit 0.
- `npm test -w @callora/notification-service`: 6 files, 175 tests pass. `npm run test:all`: every workspace passes.
  The suite has four `it.fails` pins: `resendWebhook.test.ts:423`, `:429` (F9), `:468` (cold-send retry) and
  `coldEmailInbound.test.ts:189` (F3).
- I recomputed the Svix docs test vector with `node:crypto` and it matches (`rAvfW3dJ…D0=`, 18-byte key).
- `lib/svixVerify.ts`: all three headers are required and arrays are rejected. The timestamp must be digits only and within 300 s
  in either direction. The HMAC is computed over bytes, entries must be `v1` only and 32 bytes, and comparison uses `timingSafeEqual`.
  The secret must be in `whsec_` format, round-trip through base64 and be at least 16 bytes. The legacy hex path is gone from both routes.
- Both routes verify the signature before any DB write and before `JSON.parse`. Secrets come from async `getServiceSecret` (cached 10 min,
  so KeyAccessLog is not written per request). Neither the secret nor `err.message` is returned: `resendWebhook.ts:271` now returns
  `internal_error`.
- `lib/suppression.ts:28-35`: the global path filters `organizationId: null` explicitly, so it cannot update another org's row.
- No off-limits files (§7) are touched. No schema, dependency, shared or bundle change.

### Did the old routes fail on `main` for other reasons? Yes, they were broken several times over.
- `resendWebhook.ts` (main): `getServiceSecretSync` throws on the default `db` backend (`shared/src/secrets/index.ts:32`,
  `db.ts:38-48`), so the route returned 500 before any signature check. On the `env` backend the hex HMAC never matched Svix (400).
  If it had matched, complaints and global bounces would still 500 on the null compound-unique `where`.
- `coldEmailInbound.ts` (main): the hex HMAC never matched (400). In prod it had no edge route (404). If it had got through,
  `jobId: classify:<cuid>` throws in BullMQ 5.76.4 (`node_modules/bullmq/dist/cjs/classes/job.js:1037-1039`) *after* the ColdReply and
  counter writes, with no try/catch.
- So every finding below was dead code on main. This PR makes it live wherever the routes can be reached.

## F1: production exposure (verified: not exposed today)
- **Ingress.** Caddy routes `/api/*` only to `edge:4000` (`Caddyfile`, `handle /api/*`). io only `expose`s 4004 on the internal network
  (`docker-compose.compact.yml`). edge publishes only `127.0.0.1:4000`. `deploy.yml:165` deploys `compact` + `prod`. Nothing routes straight to io.
- **`/api/email/webhook/resend` in prod.** `bundles/edge/src/index.ts:214` mounts `createAuthApp()` at `/`, and
  `services/auth-service/src/app.ts:21` runs a global `express.json()`. Edge then proxies `/api/email` via `tenantProxy`
  (`edge:316`) with `fixRequestBody`, which re-serialises the body.
  io runs `express.json()` at `bundles/io/src/index.ts:59` before `createNotificationApp()` (`:69`). body-parser 1.20.5 `raw.js:56`
  skips when `req._body` is set, so `req.body` is an object and the route returns **400 `invalid_body`** before any signature check.
  This holds even if the re-serialisation happened to be byte-identical.
- **`/api/cold-email/inbound/resend` in prod.** Edge has no matching route (`/api/cold-email/*` covers only admin, sequences, domains,
  senders and track), so the request gets the default **404**. Even with a route, io's `express.json()` would cause the same 400.
- **The only live exposure is the dev stack.** `docker-compose.yml` publishes `api-gateway` 4000 and notification-service 4008 on all
  interfaces. `services/api-gateway/src/index.ts:148-164` raw-proxies both paths correctly. A dev or staging box running
  `docker compose up` with Resend endpoints pointed at it gets the new behaviour, including findings 1 to 3. Don't point real Resend
  endpoints at a dev stack that has multi-tenant data until those are fixed.

## Findings

### 1. High — F3: inbound replies matched across all orgs (blocks F1, not this merge)
`services/notification-service/src/routes/coldEmailInbound.ts:178-184`. The `ColdRecipient.findFirst({ email: fromEmail,
status: ACTIVE|PENDING })` has no org filter, and the `to` mailbox is never used. Real `email.received` payloads carry no headers (F2),
so this fallback is the *only* matching path in practice. The `coldSend.findFirst` at `:164` is also unscoped. It is keyed on
provider ids taken from attacker-controllable `In-Reply-To` headers, but only once F2 adds headers.
**Scenario A (a shared prospect).** p@x.com is in a sequence for tenant A and one for tenant B. p replies to A's email. If B's recipient row
was updated more recently, the ColdReply (from, subject, and the body once F2 lands) is stored under B (`:202-212`). B's recipient
is set to REPLIED and B's `totalReplied` goes up. The worker then stops B's *call* outreach for p (`coldReplyWorker.ts:165-188`).
A, who actually got the reply, keeps emailing **and calling** p. This leaks data across tenants and sends unwanted contact to
someone who replied.
**Scenario B (spoofing).** Anyone can send mail to the inbound domain with `From: p@x.com` and stop any tenant's email and call sequences
for p. If SPF/DMARC is not checked, nobody needs p's mailbox to do this.
**Fix (F3):** resolve the org from the `to` address (`ColdEmailSender` → domain → org) first, then match `ColdRecipient` and `ColdSend`
within that org only. If `to` doesn't resolve, treat the reply as unmatched. Consider rejecting events that fail Resend's SPF/DKIM verdict.

### 2. High — F9: outbound events attributed to another tenant through the recipient address (blocks F1, not this merge)
`services/notification-service/src/routes/resendWebhook.ts:82-88`. When no EmailLog matches `providerMessageId`, the org is taken from
the newest EmailLog **of any org** for that address. This is the normal path, not an edge case:
- `EmailLog.providerMessageId` is nodemailer's SMTP `Message-ID` (`lib/email.ts:161`), never a Resend `email_id`.
- **Campaign sends do not write EmailLog.** `workers/emailCampaignWorker.ts:250` writes `EmailSend.providerMessageId` only. The only
  campaign EmailLog write is the test send (`routes/emailMarketing.ts:375`, `providerMessageId: null`).
- Cold sends write `ColdSend` only (`workers/coldSendWorker.ts:341`, `coldSendAdhoc.ts:301`).

So every Resend event is attributed by address. If the newest EmailLog for p@x.com belongs to tenant B (a transactional mail,
a campaign test send to p, or `/internal/send-email`) while tenant A sent the message, then:
- **Bounce** (`:92-97`): the suppression is written for **B**. A gets no suppression, so A's other sequences and campaigns keep mailing the
  bounced address (`isSuppressed` matches the org or null only, `lib/email.ts:61-66`). The cold branch stops only the one
  `ColdRecipient` (`:173-178`).
- **Cross-tenant write** (`:100`, `:112`, `:115`): B's EmailLog row is set to BOUNCED, COMPLAINED or DELIVERED because of A's email.
- **Open/click leak (qa's question: yes)** (`:252-261`): `emitTenantEvent(orgB, EMAIL_OPENED|CLICKED, { recipient, providerMessageId })`.
  `lib/webhookEmit.ts:35-43` creates a `WebhookDelivery` row *in B* holding A's Resend message id and the fact that p opened A's email.
  B can read it via `GET /api/webhooks/:id/deliveries` (`crm-service/src/routes/webhooks.ts:302-322`). The HTTP POST to B's endpoint
  is blocked today only by F8: `jobId: delivery:<id>` (`webhookEmit.ts:47`) is rejected by BullMQ, and the error is swallowed at `:51`.
  Redeliver (`webhooks.ts:349-353`) has the same bug. **Once F8 is fixed, A's open and click events are POSTed to B's endpoint.**
  Even the correct-tenant case only works by accident (A's own EmailLog happens to be newest).

Complaints (`:104`) are global by design and are not affected.
**Fix (F9):** resolve the org from `ColdSend` / `EmailSend` by `providerMessageId` *before* the EmailLog fallback, and remove the address
fallback for org attribution. With no owning row, write only a global suppression and emit no tenant event. **F8 must not ship before F9.**

### 3. Medium — cold-send branch is not retry-safe (qa finding confirmed; blocks F1 together with F9)
`resendWebhook.ts:162-208`. `coldSend.update` (`:163`) commits the `bouncedAt` / `complainedAt` guard field first. Then come
`coldSequence.update` (`:168`), `coldRecipient.update` (`:174`) and the domain penalty (`:180-201`), with no transaction. If any of those
throws, the handler returns 500 and Svix retries. On the retry, `!coldSend.bouncedAt` (`:143`) is false, `coldUpdate` stays null, and the
event is marked processed (`:204`). The recipient is **never stopped**, the counter is lost, and so is the reputation penalty and auto-cooldown.
Complaints are still covered, because the global suppression at `:104` committed earlier and `coldSendWorker.ts:100` checks it. A bounce
is covered only if `:92` wrote it for the sending org. With finding 2 it may have gone to another org, and then A keeps mailing a hard-bounced
address and its domain never cools down.
**Fix:** put the four writes in one `prisma.$transaction`, or switch the guard to `coldSend.updateMany({ where: { id, bouncedAt: null } })`
and apply the side effects only when `count === 1`, inside the same transaction.

### 4. Medium — F4: `email.delivery_delayed` and transient bounces suppress permanently (human decision; should block F1)
`resendWebhook.ts:90`. `delivery_delayed` (a temporary deferral) and every `email.bounced` regardless of `data.bounce.type` write a
permanent BOUNCED suppression. Resend emits `delivery_delayed` routinely for greylisting, so on first rollout good addresses get
suppressed and the leads are lost. This over-suppresses rather than under-suppresses, so it is not a TCPA/CASL risk and doesn't block
this merge. The plan kept current behaviour on purpose. A human should decide (proposed: Permanent bounces and complaints only) before
F1 turns it on.

### 5. Low — F7: no pre-call quota or spend cap on Gemini; the empty-body guard does close the new path (blocks F2)
`lib/coldEmailAi.ts:134` returns before `getModel()` when the body is blank. I checked every route into `classifyReply`:
- `classifyReply`'s only caller is `workers/coldReplyWorker.ts:73`.
- The only `cold-reply` producer is `coldEmailInbound.ts:75` (queue defined at `lib/queue.ts:86`).
- The only `ColdReply` creator is `coldEmailInbound.ts:202`. No other service enqueues to the queue.

So the guard covers every path, including BullMQ retries. Residual risk: the guard depends on the payload having no body. The route
still reads `data.text`, `data.body_text` and `data.html` (`coldEmailInbound.ts:146-150`). If Resend ever includes them, or F2 fetches
them, attacker-written mail to the inbound domain costs one Gemini call (up to 4 000 chars, `coldEmailAi.ts:143`) per matched email.
That cost is metered after the call with no quota or spend-cap check, which breaks rule 4, and finding 1 decides which tenant pays.
`generateOpener` reachability is unchanged by this PR.
**Fix (F7):** `assertWithinQuota` plus the spend-cap check before `model.generateContent` in both functions. This must land with or before F2.

### 6. Low — `missing_from` returns 400 without marking the event processed
`coldEmailInbound.ts:154-156`. A signed `email.received` with an empty `from` gets a 4xx, and Svix retries it until it gives up. Nothing is
written, so it is only noise. Fix (optional): mark it processed and return 200 `ignored`.

## Summary for the human
CAL-027 implements Svix verification correctly. I checked the docs vector, the timestamp window, the constant-time compare, fail-closed
secrets and verify-before-write myself. It also fixes the null-org suppression bug, keys idempotency on `svix-id` and makes the inbound
writes retry-safe. Typecheck and all tests pass. **Merging is safe** because, as verified, production cannot reach either route:
edge/io parse the JSON body (400) and edge has no inbound route (404).
The real risk is in **F1**, which makes these routes live in prod. It would switch on code that has never run:
- inbound replies attached to whichever tenant last touched the prospect (finding 1)
- bounce suppressions, EmailLog updates and open/click webhook payloads attributed to the wrong tenant (finding 2). The payloads are
  already stored in the other tenant's delivery log, and they will be POSTed to its endpoint once F8 is fixed.
- a bounce retry that can leave a recipient un-stopped (finding 3)
- permanent suppression on transient delays (finding 4)

Required order: **F3, F9 and the cold-send retry fix before F1. F9 before F8. F7 before F2. An F4 decision before F1.** Until F3/F9 land,
also avoid pointing real Resend endpoints at any dev or staging stack that holds data for more than one tenant.
