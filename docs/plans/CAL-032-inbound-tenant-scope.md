# CAL-032 — Scope inbound cold-email replies to the tenant that sent the mail

needs-approval: yes (approved 2026-11-28, D-006) · type: security · owner: backend-dev · services: notification

## Spec

**Problem.** `POST /api/cold-email/inbound/resend` (`routes/coldEmailInbound.ts:178-184`) matches a reply to a `ColdRecipient`
by the sender address alone, across **all** orgs (`email: fromEmail`, status ACTIVE or PENDING, newest `updatedAt` first).
The `coldSend.findFirst` at `:164` is also unscoped. CAL-027 security review finding 1 (High) describes two live risks:
- **Shared prospect.** p@x.com is in tenant A's and tenant B's sequences and replies to A. If B's recipient row is newer, the
  `ColdReply` (sender, subject, and the body once CAL-031 lands) is stored under B, B's recipient is set to REPLIED and B's
  `totalReplied` goes up. B's call outreach to p stops (`coldReplyWorker.ts:165-188`). A, who actually got the reply, keeps
  emailing and calling someone who replied. Data leaks across tenants.
- **Forgery.** Anyone can mail the inbound address with `From: p@x.com`. Today that stops any tenant's email and call sequences for p.

Facts the fix has to work within:
- Real `email.received` payloads carry metadata only: `data.from` (bare address), `data.to` (array), `data.received_for`,
  `data.message_id`, `data.subject`. They have no headers and no body. CAL-031 (fetching them) is parked, so the fix cannot rely
  on `In-Reply-To` or `References`.
- Cold sends set Reply-To to `seq.personaReplyTo ?? sender.replyToEmail ?? (none, so the sender's fromEmail)`
  (`workers/coldSendWorker.ts` ~297, `coldSendAdhoc.ts` ~263). `personaReplyTo` is chosen by the tenant and can be any address.
- `ColdEmailDomain.organizationId` is null for platform-shared pool domains, so a `to` address on a pool domain does not identify
  an org by itself.
- `From:` is unauthenticated, so a reply cannot be attributed on the sender address alone.

The mechanism is the architect's decision. It may change the Reply-To address that prospects see or that tenants configure, which
is why this item is `needs-approval: yes`. If the architect's plan leaves Reply-To and persona settings exactly as they are, the
human can confirm that and the flag can be cleared at plan review.

**Acceptance criteria** (outcomes; the test in each criterion is what qa writes)
1. A reply is attributed only to the org whose send it answers. Setup: p@x.com is ACTIVE in sequences of org-a and org-b, org-b's
   row has the newer `updatedAt`, and the reply answers org-a's send. Result: the `ColdReply` is created with `organizationId`
   org-a and org-a's recipient and sequence are updated. No org-b row (recipient, sequence, reply, counters) changes.
2. The same holds with the rows' `updatedAt` order reversed, and when p is a recipient of the same org in two sequences
   (the reply goes to the sequence whose send it answers, never to a different one by recency).
3. A reply that cannot be tied to exactly one org's send is recorded as unmatched. The route returns 200 `matched: false`, marks
   the event processed, and creates no `ColdReply`, changes no `ColdRecipient` status, `nextSendAt` or `ColdSequence` counter, and
   enqueues no classify job. This covers: no resolvable send, a `to`/`received_for` address that matches no tenant send, and a
   candidate set that spans more than one org.
4. A forged From cannot pause a sequence. A signed `email.received` with `From: p@x.com` that carries no proof that it answers a
   send to p (what counts as proof is the architect's mechanism, and it must not be derivable from p's address or any other
   public or attacker-guessable value) is handled as unmatched under criterion 3. Test: a forged event for an address that is ACTIVE in two
   orgs leaves both recipients ACTIVE and both `totalReplied` unchanged.
5. A `to` or `received_for` address on a platform-shared pool domain (`ColdEmailDomain.organizationId` null) never attributes a
   reply to an org on that basis alone. A tenant-chosen `personaReplyTo` or `replyToEmail` value cannot make a reply
   attribute to a different org's send.
6. Cross-tenant negative tests (qa) cover each of: shared prospect (criteria 1 and 2), forged From (4), pool domain (5), an event
   referencing org-b's send material while the sender address is only in org-a's sequence (no attribution to either by address alone),
   and a payload field naming an org (`organizationId`, `org`) having no effect.
7. Unchanged behaviour for a legitimate, uniquely attributable reply: one `ColdReply` per `svix-id`, recipient set to REPLIED and
   `totalReplied` incremented only when `stopOnReply` is true, all in one transaction, classify job queued with the colon-free
   `jobId`, event marked processed, and a retried delivery after a partial failure creates and counts nothing twice
   (existing CAL-027 tests 16, 17, 23, 24 keep passing).
8. Svix verification, `svix-id` idempotency and the `email.received` type filter are unchanged. An unmatched event is still
   idempotent (a retry gets 200 `idempotent: true`).
9. The pinned `it.fails("attaches a reply to the org that owns the mailbox it was sent to")` in
   `src/__tests__/coldEmailInbound.test.ts` (~189) becomes a passing `it`. It may be rewritten to match the chosen mechanism,
   but it must still assert that the reply lands on the owning org and not on the more recently updated one.
10. Any new matching input is read from our own rows (`ColdSend`, `ColdRecipient`, `ColdEmailSender`, `ColdEmailDomain`), never
    taken as an org id from the payload. Any change visible to tenants or prospects (Reply-To value, new settings) is listed in the
    PR description and was approved before merge.
11. Operators can find unmatched replies: each unmatched event logs one line with the `svix-id` and the reason, with no email
    address or subject in the log.

**Out of scope**
- Fetching inbound headers and body (CAL-031, parked; also needs CAL-036).
- Outbound event attribution in `resendWebhook.ts` (CAL-038) and its retry safety (CAL-039).
- Production routing of the Resend webhooks through the edge and io bundles (CAL-030 / F1). This item must land before it.
- Rejecting mail by SPF/DKIM verdict. The architect may propose it, but it is not required here because verdicts are not in the metadata payload.
- A tenant-facing view of unmatched replies.
- Reconciling historic `ColdReply` rows. The route has never run in production, so there is no data to repair.

**Compliance / security notes**
- Tenant isolation (CLAUDE.md rule 1): the org must come from our own rows, never from the payload. The `From:` address is
  untrusted input and is not an org identifier.
- Failing safe means a missed pause, not a wrong one. An unattributed reply leaves sequences running, which is acceptable only
  because replies that do attribute still stop the right sequence, and CAN-SPAM/CASL opt-out handling (unsubscribe, suppression) is a separate path and is untouched.
  The architect should state in the plan how often real replies are expected to go unmatched under the chosen mechanism.
- Cost (rule 4): no new Gemini or other metered calls. Unmatched events enqueue nothing.
- needs-approval: yes, because the fix may change the Reply-To that prospects see and the behaviour tenants configure through `personaReplyTo`.
  Also blocks CAL-030, so the human should see the plan before build.

## Technical plan

Status: **options analysis plus a recommended plan. The human picks the mechanism (see "Decision needed" at the end) before build.**

### What I checked before writing this

- `routes/coldEmailInbound.ts`: the header path (`:38-47`, `:158-168`) reads `data.headers`. Real `email.received` payloads never
  contain headers, so this path is dead. The only path that runs is the unscoped `fromEmail` fallback (`:177-185`).
- Where replies go today: Reply-To is `personaReplyTo ?? sender.replyToEmail ?? (absent, so the reply goes to sender.fromEmail)`
  (`workers/coldSendWorker.ts:297-300`, `workers/coldSendAdhoc.ts:263-266`). Callora only sees a reply if that address is on a domain
  with Resend receiving (an MX record) turned on. A reply to a tenant's own Google or Microsoft inbox never reaches us, now or under any
  option below except (a).
- The ColdSend id exists before the send. Both workers create the `QUEUED` row first (`coldSendWorker.ts:197-209`,
  `coldSendAdhoc.ts:199-211`) and already pass `send.id` into rendering. So a per-send token needs no schema change.
- HMAC pattern already in the service: `lib/coldEmailRender.ts:29-33` (`trackSecret()`, no default, CAL-019) and `:46-67`
  (`signTrackingHash`/`verifyTrackingHash`, `timingSafeEqual`). The tracking hash (`HMAC(key, sendId)`, 16 hex) is printed in every
  click and open URL, and it also ends up in our gateway access logs. A reply token must therefore use a **different** HMAC input.
- Message-ID (for option b). `lib/resendClient.ts:137-157` sends no `Message-ID` header. Resend returns `{ id }`, a UUID
  (`49a3999c-…` in the docs). Resend's public docs (send-email, retrieve-email, `email.sent` webhook, read 2026-11-28) list the RFC
  Message-ID as a separate `message_id` field. Their example value (`<111-222-333@email.example.com>`) is not derived from the id, and
  nothing in the docs says it is `<id@resend.dev>`. The assumption at `coldSendWorker.ts:286-287` and `coldEmailInbound.ts:158-160` is
  therefore unsupported. `ColdSend.providerMessageId` holds the UUID, and a prospect's `In-Reply-To` will **not** reference it. This
  needs one live send to confirm. It also means multi-step threading is probably broken today (follow-up F-1 below).
- Resend receiving accepts mail to **any** local part at a receiving domain (docs: "You will receive emails sent to any address at
  your Resend domain"). `email.received` carries `to`, `cc`, `received_for` and `message_id`, but no headers or body. The receiving API
  (`GET /emails/receiving/{email_id}`) returns `headers`, `html`, `text`, and `authentication.{spf,dkim,dmarc}`. Resend's rate limit
  is 10 req/s per team, shared with sends. Received mail counts toward the Resend quota.
- `reply_to` on `POST /emails` accepts a string or an array of strings (Resend send-email docs).
- Cold-send workers and the inbound route both run in the io bundle (`bundles/io/src/index.ts:69,105`), so signer and verifier read
  the same env. io has no `COLD_EMAIL_TRACK_SECRET` (`docker-compose.compact.yml:146-178`), so `trackSecret()` falls back to
  `NEXTAUTH_SECRET` in production.

### Options

| | (a) HMAC token in Reply-To on a platform reply domain | (b) Fetch received headers, match `In-Reply-To`/`References` | (c) Attribute by tenant-owned `to` mailbox | (d) Token in our own `Message-ID` (variant of b) |
|---|---|---|---|---|
| How a reply is attributed | Reply-To local part `r-<sendId>-<mac>`, where mac = 24 hex of `HMAC-SHA256(trackSecret(), "cold-reply:v1:" + sendId)`. Inbound verifies the mac and loads the ColdSend by id. The org comes from that row. | `GET /emails/receiving/{email_id}` → `in-reply-to` / `references` → match a stored outbound Message-ID | `to` → `ColdEmailSender.fromEmail` → domain → `organizationId` non-null → recipient by `(org, fromEmail)` | We set `Message-ID: <cs-<sendId>.<mac>@<sending domain>>`. The prospect's client echoes it in `In-Reply-To`, which we fetch as in (b) and verify as in (a) |
| Survives forged From (AC 4) | **Yes.** The token is in the mail only the prospect received. 96-bit mac, not derivable from the address or the tracking hash. | Yes, if the Message-ID is unguessable (SES/Forge ids are random-looking). In-Reply-To is attacker-written, but the attacker doesn't know the value. | **No.** Sender mailboxes are public (they're the From of every cold email). A forger stops all of one tenant's sequences for p. | Yes (HMAC) |
| Visible change | Prospects see Reply-To `r-…@reply.<platform domain>`. With a tenant reply-to set, they see two Reply-To addresses (default) or the tenant address is replaced (alternative). Tenants: none in UI. | None | None | None visible. Message-ID is hidden |
| Real replies left unmatched (estimate, nothing measured: the route has never run in prod) | About 2–5% of reply-button replies (prospect writes fresh to the From address, a client drops the second Reply-To, the prospect deletes the token address, key rotation). Status gate unchanged, so replies from COMPLETED/REPLIED recipients stay unmatched as today. Every reply-button reply **reaches** us, whatever the tenant's MX setup. | About 3–10% of replies that reach Resend (clients or gateways that drop In-Reply-To, fetch failures after Svix gives up), and **100%** of replies to tenant inboxes, which never reach Resend. Doesn't work at all until we know our outbound Message-ID (see "What I checked"). | 100% of replies to shared-pool senders (most new tenants), and any prospect in two sequences of one org (can't pick the sequence, AC 2). | Like (b), only if Resend keeps a custom Message-ID (undocumented, needs a live test) |
| Files / services | notification-service only: new `lib/replyToken.ts`, `lib/resendClient.ts` (type), `lib/coldEmailRender.ts` (export key accessor), both workers, `routes/coldEmailInbound.ts` | notification-service: `lib/resendClient.ts` (new GET), `routes/coldEmailInbound.ts`, plus either a capture step for outbound `message_id` (worker extra GET per send, or `resendWebhook.ts`, which collides with CAL-038/039) | notification-service: `routes/coldEmailInbound.ts` only | (b) plus both workers (`headers`) |
| Schema | None | Additive `ColdSend.rfcMessageId String? @unique` (db-migration) unless (d) works | None | None |
| Resend / DNS / ops | One platform reply domain (e.g. `reply.<platform domain>`) added in Resend, DKIM-verified, receiving on, MX record, DMARC `p=reject`. New non-secret env `COLD_EMAIL_REPLY_DOMAIN`. Recommended: a dedicated `COLD_EMAIL_TRACK_SECRET` in io | Receiving MX on **every** sending domain (pool and each tenant domain). Impossible for tenant domains that host a real inbox. `RESEND_API_KEY` already allow-listed. | Same MX-per-domain need as (b) | As (b), plus a live check that Resend preserves the header |
| Effort | backend about 1 day, qa about 1 day, devops 30 min, ops DNS about 1 h plus propagation | backend 1.5–2 days, db-migration 0.5 day, qa 1 day, plus a spike to learn the real Message-ID | backend 0.5 day (but fails AC 4) | (b) minus migration plus a spike that may fail |

**(b) and CAL-031 in detail.** (b) needs exactly one part of CAL-031: a `getReceivedEmail(emailId)` wrapper on `GET
/emails/receiving/{id}` in `resendClient.ts`. It reads `RESEND_API_KEY` through `getServiceSecret` (already the pattern in
`resendFetch`), wrapped in `timeVendorCall` and the circuit breaker. Only `headers` (and optionally `authentication.dmarc`) would be
read. The response also carries `html`/`text`, which must be discarded and neither stored nor classified, so CAL-036 (quota before
Gemini) is not pulled in. Costs:
- About 100–500 ms per inbound event inside the webhook.
- One Resend API call per reply, against the shared 10 req/s team limit. Reply volume is a few % of sends, so bursts are the only risk.
- Failure handling: 429, 5xx or a timeout returns 500 so Svix retries (idempotency already covers it). A 404 is treated as unmatched.
  After Svix's last retry, the reply is a missed pause, which is the safe direction.
- The fetch alone doesn't work. It also needs the real outbound Message-ID, which means a schema column plus a capture step (an extra
  `GET /emails/{id}` per send doubles API use; capturing from `email.sent` edits `resendWebhook.ts`, which CAL-038/039 own), or the
  unverified (d).
- `authentication.dmarc` is a useful second signal but not proof on its own: many prospect domains have no DMARC, and a genuine From
  still doesn't say which tenant's send it answers.

**Other things considered.**
- (a2) Same token, but on a receiving-enabled subdomain of each *sending* domain, so Reply-To aligns with From. Better for
  deliverability, but it needs per-domain MX and Resend setup, including on tenant DNS. The inbound code from (a) needs no change,
  because it never trusts the domain, only the mac. A later config change, not this item.
- Per-recipient `ColdRecipient.unsubToken` in the local part. Rejected: cuid is not a secret, and it's per recipient rather than per
  send (weaker for AC 2).
- Forwarding replies to the tenant's inbox from Callora. Needs the body (CAL-031/036). Later.
- (a) plus (c) as a narrowing filter. Adds nothing once the token is required.

### Recommendation

**(a): an HMAC reply token in the Reply-To local part, on one platform reply domain.** By default the tenant's configured reply-to is
kept as a second Reply-To address. Reasons:
- It is the only option that meets AC 4 without the parked CAL-031 work and without new Resend API calls (rule 4 untouched).
- It needs no schema change and no `shared/` change. It doesn't touch `resendWebhook.ts`, so no conflict with CAL-038/039/033 (D-005).
- It is the only option where replies reach Callora regardless of the tenant's MX setup. (b) and (c) only see replies to mailboxes on
  Resend-receiving domains, and they need MX changes on every sending domain.
- The proof is per send, so AC 2 (two sequences in one org) is exact rather than heuristic.
- Rollback is an env var. With `COLD_EMAIL_REPLY_DOMAIN` unset, Reply-To is byte-for-byte today's, and inbound fails safe (unmatched).

The cost is a prospect-visible Reply-To change, which is why this stays `needs-approval: yes`.

#### Approach
Add `lib/replyToken.ts`, modelled on `signTrackingHash`/`verifyTrackingHash` in `lib/coldEmailRender.ts:46-67`. It uses the same key
(`trackSecret()`, exported from `coldEmailRender.ts`, behaviour unchanged) with a distinct HMAC input, `"cold-reply:v1:" + sendId`, so
a tracking hash can never be used as a reply token. Both workers build Reply-To through one helper, `buildReplyTo`, at the point where
they already compute `replyTo`, using the `send.id` they already hold. The tenant's configured address keeps its precedence
(`personaReplyTo ?? replyToEmail`) and is listed **first** when present. If a client only answers the first address, the tenant still
gets the mail, and detection is lost (the safe direction).

The inbound route keeps signature, idempotency, the type filter and the stored-reply short-circuit (`:84-139`) exactly as they are. It
replaces `:141-192` with these steps:
1. Collect addresses from `data.to`, `data.cc` and `data.received_for`.
2. Parse token local parts. The domain is ignored: it is never trusted, so a domain change or (a2) needs no code change.
3. Require exactly one distinct valid sendId.
4. Load the `ColdSend` by id, then its `ColdRecipient` and `ColdSequence`. Require that all three share `organizationId` and that
   recipient and send share `sequenceId`.
5. Apply today's status gate (ACTIVE/PENDING).
6. Run today's transaction, now with `sendId` set.

The `fromEmail` fallback and the dead header path (`extractMessageIds`) are deleted. CAL-031 can reintroduce header matching as a
second unguessable signal later. `From` is still parsed and stored as `ColdReply.fromEmail` (data, not identity) and is not compared to
`send.email`; see risks.

Token format (load-bearing for qa):
- Address: `r-<sendId>-<mac>@<COLD_EMAIL_REPLY_DOMAIN>`.
- mac: the first 24 lowercase hex characters (96 bits) of the HMAC.
- Local part: 52 characters (limit 64).
- Parse: lower-case the address, then match the local part against `^r-([a-z0-9]{20,40})-([0-9a-f]{24})$` and compare with
  `timingSafeEqual`.
- No expiry, because replies arrive weeks later. Not gated on `ColdSend.status`: a retried send can leave a FAILED row whose mail was
  in fact delivered.

#### Changes by owner

**backend-dev, notification-service (one task).** May touch only:
- `services/notification-service/src/lib/replyToken.ts` (new). Exports:
  ```ts
  export function replyAddressFor(sendId: string): string | null;     // null when COLD_EMAIL_REPLY_DOMAIN is unset/blank
  export function parseReplyToken(address: string): string | null;    // sendId if the mac verifies; never throws (fail closed)
  export function isReservedReplyAddress(address: string): boolean;   // parses as a token OR domain === COLD_EMAIL_REPLY_DOMAIN
  export function buildReplyTo(args: { sendId: string; configured: string | null }): string | string[] | undefined;
  ```
  `buildReplyTo` rules:
  - Domain unset: return `configured ?? undefined`, which is exactly today's value.
  - Domain set, no `configured`: return the token address.
  - Domain set and `configured`: return `[configured, token]` (tenant address first; decided in D-006).
  - `configured` is a reserved address: drop it and log `[cold-send] reserved reply-to dropped sendId=<id>`, with no address in the
    log. This is the AC 5 guard: a tenant can't paste another org's token address into `personaReplyTo`/`replyToEmail`.
  - `COLD_EMAIL_REPLY_DOMAIN` is non-secret config, read from `process.env` (rule 2 allows it).
- `src/lib/coldEmailRender.ts`: `export` the existing `trackSecret` (no other change).
- `src/lib/resendClient.ts:125`: `reply_to?: string | string[]` (the body at `:152` passes it through unchanged).
- `src/workers/coldSendWorker.ts:296-300`: `replyTo = buildReplyTo({ sendId: send.id, configured: seq.personaReplyTo ??
  allocated.sender.replyToEmail ?? null })`.
- `src/workers/coldSendAdhoc.ts:262-266`: the same, with `outreachSeq?.personaReplyTo`.
- `src/routes/coldEmailInbound.ts`:
  - Update the header comment `:10-12`.
  - Delete `extractMessageIds` (`:38-47`) and `:152`, `:158-185`.
  - Add the token resolution described in the Approach.
  - Add a single `unmatched(eventId, svixId, reason)` helper. It does
    `console.warn("[cold-email-inbound] unmatched svix-id=<id> reason=<reason>")`, then `markProcessed`, then returns 200
    `{ received: true, matched: false }`.
  - Reasons: `no_token`, `invalid_token`, `multiple_tokens`, `send_not_found`, `recipient_mismatch`, `recipient_not_active`.
  - Never log an address (including the token address) or the subject (AC 11).
  - `missing_from` 400 stays as today.

Not touched: `routes/resendWebhook.ts` (CAL-038/039), suppression and unsubscribe (D-005, CAN-SPAM/CASL path), `coldReplyWorker.ts`,
the config route validators (follow-up F-4).

**qa.** May touch only:
- `services/notification-service/src/__tests__/coldEmailInbound.test.ts`
- `src/__tests__/replyToken.test.ts` (new)
- `src/__tests__/coldSendReplyTo.test.ts` (new, worker wiring)

Avoid `src/__tests__/helpers/fakePrisma.ts` unless needed: CAL-039 runs in parallel. It already supports `coldSend.findUnique`.

**devops.** May touch only:
- `docker-compose.yml` (notification-service env) and `docker-compose.compact.yml` (io env): add
  `COLD_EMAIL_REPLY_DOMAIN: ${COLD_EMAIL_REPLY_DOMAIN:-}`. Do not edit `.env.production.example` (CLAUDE.md §7, production `.env*`):
  document the key in the runbook instead; adding it to the template needs the human. Passing `COLD_EMAIL_TRACK_SECRET` into io is **not** part of this item: it is CAL-025. Note in the runbook that
  reply tokens are signed with the same key, so CAL-025 should land before production.
- `docs/ops/CLIENT_ONBOARDING_CHECKLIST.md` (Resend section `:67-78`):
  - Add the reply domain in Resend, verify DKIM, turn receiving on, add the MX record, publish DMARC `p=reject`, and set the env.
  - Note that rotating the tracking key orphans in-flight reply tokens.

**Human / ops (not an agent task).** Choose the reply domain. It is visible to prospects; a neutral, dedicated domain is better than a
pool sending domain. Do the DNS and Resend dashboard steps before CAL-030 enables production delivery.

**frontend-dev, db-migration:** none.

#### Schema
None. `shared/` is untouched. No new secret in `ALLOWED_SECRETS`.

#### Cross-cutting checks
- **Tenant scoping (rule 1):**
  - The org comes from the `ColdSend` row named by an HMAC-verified id. It is cross-checked against `ColdRecipient` and `ColdSequence`.
  - New queries: `coldSend.findUnique({ id })`, `coldRecipient.findUnique({ id: send.recipientId })`,
    `coldSequence.findUnique({ id: recipient.sequenceId })`.
  - No payload field is read as an org, sequence or recipient id. The `to` domain and the pool are never used for attribution.
- **Secrets (rule 2):** no vendor secret added. `RESEND_INBOUND_SECRET` via `getServiceSecret` is unchanged. The HMAC key is the
  existing internal `trackSecret()` and is never logged.
- **Quota / spend cap (rule 4):** no new metered or vendor calls. Unmatched events enqueue nothing.
- **DNC / consent / suppression (rule 5):** untouched. Correct attribution makes the reply-driven stop in `coldReplyWorker.ts:162-188`
  land on the right tenant.
- **Webhook signatures and idempotency (rule 6):** untouched. The raw-body mount stays.
- **Audit log (rule 7):** not applicable (no platform mutation).
- **Visible changes (AC 10):** the Reply-To value. The PR description must list it.

#### Tests required (qa)
`replyToken.test.ts` (set `COLD_EMAIL_TRACK_SECRET` and `COLD_EMAIL_REPLY_DOMAIN` with `vi.stubEnv`)
1. Round trip: `parseReplyToken(replyAddressFor(id))` returns `id`. Upper-cased input also returns `id`. The same local part on a
   different domain also returns `id`.
2. These return null: mac flipped by one character; a valid mac moved to another sendId; `r-<id>-<signTrackingHash(id) padded>` (the
   public tracking hash must not work); an HMAC over the prospect's address; a too-short mac; a non-token local part; an empty string.
3. The local part is at most 64 characters for a 25-character cuid.
4. With `COLD_EMAIL_REPLY_DOMAIN` unset, `replyAddressFor` returns null and `buildReplyTo({ configured: "x@t.test" })` returns
   `"x@t.test"`; with `configured: null` it returns `undefined` (exactly today).
5. With the domain set: no configured address gives the token string; a configured address gives `[configured, token]`. A configured
   address that is another send's token address, or any address at the reply domain, is dropped (AC 5). The dropped-address log line
   contains no address.

`coldSendReplyTo.test.ts` (mock `senderPool`, `meterAndCharge`, `coldEmailBilling`, `resendClient`, `email.isSuppressed`,
`coldEmailAi`, `spamLinter`)
6. `coldSendDispatch` and `dispatchAdhocColdSend` call `sendResendEmail` with a `reply_to` containing
   `replyAddressFor(<the id of the ColdSend row they created>)`. With `personaReplyTo` set it comes first.

`coldEmailInbound.test.ts`. Change the default fixture to seed `coldSend { id: "send-1", recipientId: "rcpt-1", sequenceId: "seq-1",
organizationId: "org-1" }` and put `replyAddressFor("send-1")` in `data.to`. Give sequences an `organizationId`.
7. AC 1, shared prospect. p is ACTIVE in org-a (`updatedAt` 100) and org-b (200), and the token is for send-a. Expect: the reply is on
   org-a with `sendId` send-a, rcpt-a is REPLIED, and seq-a `totalReplied` is 1. rcpt-b `status` and `nextSendAt` are unchanged, seq-b
   `totalReplied` is 0, and there is no org-b reply.
8. AC 2: the same test with `updatedAt` reversed. Also, p in two sequences of org-a with the token for the older one: only that
   sequence changes.
9. AC 3, each case returning 200 `matched: false` with processed set:
   - `to` is the tenant sender mailbox, no token
   - a valid-mac token for a non-existent send id
   - valid tokens for send-a (org-a) and send-b (org-b) in `to` + `cc`
   - an invalid mac

   Each case writes only `resendWebhookEvent` (`fakeDb.writes()`), calls no queue add, and logs exactly one `console.warn` line that
   contains the svix-id and the reason and does not contain the from address, the subject or any `to` address.
10. AC 4, forged From. p is ACTIVE in org-a and org-b. `From: p`, and `to` contains org-a's sender mailbox, a pool mailbox,
    `r-<send-a>-<tracking hash>` and `r-<send-a>-<HMAC of p's address>`. Expect unmatched, both recipients ACTIVE, both `totalReplied`
    0.
11. AC 5: `to` is a pool sender (`coldEmailDomain.organizationId: null`) for which p is a recipient → unmatched.
12. AC 6:
    - `to` is org-b's tenant-owned sender mailbox while p is only in org-a → unmatched, nothing written for either org.
    - `headers: { "in-reply-to": "<prov-b@resend.dev>" }` with org-b's `providerMessageId`, plus a valid token for send-a → lands on
      org-a only. This replaces the old "prefers the In-Reply-To thread" test.
    - `organizationId`, `org`, `sequenceId` and `recipientId` naming org-b at the top level and inside `data`, next to a send-a token →
      org-a.
13. AC 9: flip `it.fails` (~189) to `it("attaches a reply to the org whose send the reply token names, not the more recently updated
    one")`, using a token for org-a's send.
14. Status gate: a valid token whose recipient is REPLIED, BOUNCED, UNSUBSCRIBED or COMPLETED → unmatched `recipient_not_active`.
    `recipient_mismatch`: the send's `organizationId` differs from the recipient's → unmatched.
15. AC 7: the existing tests (stopOnReply on and off, colon-free `jobId`, display-name From parsing, missing From 400, queue-fail retry,
    markProcessed-fail retry, transaction rollback for `coldRecipient`/`coldSequence`) pass on the token fixture. The retry test now
    asserts `coldSend.findUnique` is **not** called on the retry (stored-reply short-circuit), instead of `coldRecipient.findFirst`.
16. AC 8: a retry of an unmatched event → 200 `idempotent: true`. The signature, type-filter and secret tests are unchanged.

Gates: `npm test -w @callora/notification-service`, `npx tsc -p services/notification-service --noEmit`, `npm run test:all`.

#### Risks & rollback
- **Rollback:**
  - Unset `COLD_EMAIL_REPLY_DOMAIN`: Reply-To reverts to today's exact value, and every inbound reply goes unmatched (fail safe, no
    wrong pauses).
  - Full revert: revert the single PR (no migration).
- **Key rotation:** a new `COLD_EMAIL_TRACK_SECRET` (or `NEXTAUTH_SECRET` while io falls back to it) orphans outstanding tokens. Those
  replies go unmatched until the sequences end. Mitigation: the devops task, plus the runbook note.
- **Deliverability:** a Reply-To domain different from the From domain is a mild spam signal. The domain is shared by every tenant.
  The shared gateway domain is already in every cold email's tracking and unsubscribe links, so the new exposure is small. Mitigation:
  a dedicated domain with DMARC `p=reject`, watch the reputation dashboards, and move to (a2) if needed.
- **Two Reply-To addresses:**
  - Prospects may find the second address odd and delete it, leaving the reply unmatched (fail safe).
  - If the tenant address is also Resend-receiving, Resend may emit one event per address. With `stopOnReply` off, that can store a
    duplicate `ColdReply`. Low likelihood. Follow-up: de-duplicate on inbound `data.message_id`.
- **From is not compared to the recipient:** a colleague or alias replying to the thread still pauses the right recipient, which is
  wanted. A recipient who forwards the mail lets the forwardee pause that one recipient, which is equivalent to the recipient's own
  action. Requiring `fromEmail === send.email` is a one-line hardening (more unmatched replies from aliases) if the human prefers it.
- **More auto-replies (out-of-office) reach us and pause sequences.** Same behaviour as the current design intends.
- **`coldReplyWorker.ts:166-170` matches outreach rows by `reply.fromEmail`.** When From ≠ recipient, the cross-channel stop misses.
  Follow-up F-3.

#### Order
1. The human decides the mechanism and the Reply-To policy, and picks the reply domain.
2. In parallel: backend-dev (one notification-service task), qa (writes against the signatures above), devops (compose env plus
   runbook).
3. qa runs the gates on the merged branch, then security review, then the human merges.
4. Ops DNS and Resend setup can happen any time before CAL-030. CAL-030 stays blocked on this item, CAL-038, CAL-039 and CAL-033.

#### Proposed follow-ups (for the product-owner to file)
- F-1: step threading uses an undocumented `<email_id@resend.dev>` Message-ID (`coldSendWorker.ts:286-287`). Verify with a live send,
  and store or derive the real `message_id`.
- F-2: replies from COMPLETED recipients (after the last step) are dropped by the status gate. Decide whether to store and count them.
- F-3: `coldReplyWorker.ts` keys two things on `reply.fromEmail`: the cross-channel stop (`:166-170`) and the UNSUBSCRIBE suppression
  (`:81-96`). It should use the recipient's email (and, for UNSUBSCRIBE, probably both addresses). The second one is moot until
  CAL-031, because classification sees an empty body and returns OTHER. Both are already scoped to `reply.organizationId`, which this
  item now makes correct.
- F-4: reject reserved reply-domain addresses at config time (`coldEmailSequences.ts:63`, `outreachSequences.ts:31`,
  `coldEmailDomains.ts:207,255`, `coldEmailAdmin.ts:269,317`). The send-time guard already makes this cosmetic.
- F-5: when CAL-031 is unparked, add In-Reply-To matching as a second signal, for replies written fresh to the From address.

### Decision (2026-11-28, Kavinda — D-006)
- Mechanism **(a)**: HMAC reply token in Reply-To on one platform reply domain.
- Tenant-configured reply-to: **tenant address first, token address second**.
- No reply-to configured (decided after security review finding 1): **sender `fromEmail` first, token second**. `buildReplyTo`
  takes `fromEmail` as a separate argument so that with the domain unset Reply-To stays exactly today's value (`configured ?? undefined`).
  A `fromEmail` that is reserved (on the reply domain or token-shaped) is dropped like a configured one.
- No requirement that the reply comes from the recipient's own address: the token is enough.
- Reply domain: **chosen at deploy** via `COLD_EMAIL_REPLY_DOMAIN`. Unset means today's Reply-To and replies fail safe as unmatched.

### Decision needed (as written by the architect)
Choose the attribution mechanism. My default is **(a), an HMAC reply token in Reply-To on one platform reply domain**. It is the only
option that meets AC 4 with no schema change, no new Resend API calls and no MX changes on tenant domains. (b) leaves Reply-To exactly
as it is, but it only sees replies to Resend-receiving mailboxes, needs the parked CAL-031 fetch, and also needs a schema column or an
unverified Resend behaviour, because our stored id is not the Message-ID prospects reply to. (c) fails the forgery criterion.

The trade-off of (a) is a prospect-visible Reply-To. Within (a), pick the policy for sequences or senders where the tenant set a
reply-to:
- **default:** Reply-To lists the tenant address first and the token address second. Tenants keep getting replies in their inbox, and
  Callora detects them. Prospects see a second address.
- **alternative:** keep the tenant's address alone. No visible change for those tenants, but their replies are never detected, so
  `stopOnReply` won't fire for them.

Also confirm the reply domain name, and whether a reply must come from the recipient's own address (default: no).

## Log
- 2026-11-28 product-owner: spec written
- 2026-11-28 architect: options + recommended plan written
- 2026-11-28 human: chose option (a), tenant reply-to first + token, no sender check, reply domain at deploy (D-006)
- 2026-11-28 devops: COLD_EMAIL_REPLY_DOMAIN in both compose files + reply-domain onboarding steps (3496fe1)
- 2026-11-28 backend-dev: per-send reply token (lib/replyToken.ts), buildReplyTo in both cold-send workers, token-only attribution + unmatched() in coldEmailInbound, From fallback removed; inbound tests need qa update
- 2026-11-28 qa: inbound tests rewritten to the reply-token mechanism, replyToken + worker Reply-To tests added; 270 notification tests pass, 13 mutations caught, no production bugs (998a13a)
- 2026-11-28 backend-dev: buildReplyTo takes fromEmail; no reply-to configured + domain set gives [sender fromEmail, token] (D-006 update); tests updated
- 2026-11-28 security-reviewer: PASS WITH NOTES (docs/reviews/CAL-032-security.md). Before COLD_EMAIL_REPLY_DOMAIN is set in prod: human decides Reply-To when no tenant reply-to is configured (finding 1), CAL-025 lands first (finding 2). Before CAL-031: F-3 (reply worker keys on recipient.email, finding 3) and message_id de-dup (finding 4).
- 2026-11-28 human: finding 1 decided: no reply-to configured → [sender fromEmail, token] (D-006 updated, bca25f6)
- 2026-11-28 security-reviewer: re-review of bca25f6..c366a98: PASS WITH NOTES (docs/reviews/CAL-032-security.md). Finding 1 resolved (replyToken.ts:108,113; workers pass sender fromEmail; reserved first address dropped to token-only). Before COLD_EMAIL_REPLY_DOMAIN is set in prod: CAL-025 first (finding 2), reply-domain DNS, no Resend receiving on sending/pool domains (finding 4). Before CAL-031: F-3 (finding 3) and message_id de-dup (finding 4).
