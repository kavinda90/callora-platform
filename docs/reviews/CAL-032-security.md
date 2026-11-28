# CAL-032 — security review

Branch `cal-032-inbound-tenant-scope` vs `main`. First review: commits 4a34d6e..4bc2752. Re-review: 4bc2752..c366a98 (bca25f6 D-006
update, c366a98 implementation). Reviewer: security-reviewer · 2026-11-28
Plan: `docs/plans/CAL-032-inbound-tenant-scope.md`. Decision: `docs/decisions.md` D-006. Origin: `docs/reviews/CAL-027-security.md` finding 1.

**Verdict:** PASS WITH NOTES (unchanged after re-review)

The branch closes CAL-027 finding 1. A reply is now attributed only through an HMAC-verified per-send token, and the org comes
from our own `ColdSend` row. That row is cross-checked against `ColdRecipient` and `ColdSequence`. The `fromEmail` fallback is gone.
Nothing here blocks the merge.
- Finding 1 is **resolved** by the human's D-006 update (c366a98).
- Finding 2 (CAL-025 ordering) must be settled before `COLD_EMAIL_REPLY_DOMAIN` is set in production.
- Findings 3 and 4 must be fixed before CAL-031 (bodies) lands. Finding 4 is now more likely than first assessed (see below).

## Verified independently
- `npx tsc -p services/notification-service --noEmit`: exit 0, at 4bc2752 and again at c366a98.
- `npm test -w @callora/notification-service`: 8 files, 270 tests pass at 4bc2752 and 274 at c366a98. `npm run test:all` at 4bc2752:
  10/10 workspaces pass.
- `docker compose -f docker-compose.yml config -q` and `docker compose -f docker-compose.compact.yml config -q`: both exit 0. When rendered,
  `COLD_EMAIL_REPLY_DOMAIN: ""` appears only on `notification-service` (dev) and `io` (compact), which are the services that run the
  cold-send workers and the inbound route. The re-review range has no compose change.
- **Off-limits (§7):** the diff touches no `.env*`, `deploy.yml`, `Caddyfile`, existing migration, `shared/**`, `legacy_cli/` or
  `docs/history/`. No schema, dependency or bundle change. `.env.production.example` was left alone as the plan says, and the key is
  documented in the runbook. The re-review range touches only `lib/replyToken.ts`, both workers, two test files, the plan and
  `docs/decisions.md`.
- **PR #10 (CAL-039):**
  - At 4bc2752, `git merge-tree` of this branch with `cal-039-cold-send-retry` had no conflicts. The only shared file is
    `docs/backlog.md`, and it merges cleanly. I ran the notification suite on the merged tree in a scratch copy: 9 files, 328 tests
    pass. CAL-039's `fakePrisma.ts` rewrite (queued `failOnce`, tx delegates, mutex) is compatible with this branch's tests.
  - At c366a98, `merge-tree` is still clean. I did not rerun the suite on that tree; the new commits touch no file CAL-039 changes.
  - Merge order doesn't matter, but whoever merges second should rerun the suite.

## Judgements on the points asked

**Token security: sound.**
- *MAC.* 24 hex = 96 bits (`replyToken.ts:24,34-40`). A forger needs a valid sendId and has to guess the MAC with one inbound email
  per guess, metered by Resend. 2^96 is out of reach. The sendId is not secret (it is in every click and open URL), and the design does
  not rely on it being secret.
- *Key and domain separation.* The key is `trackSecret()`: `COLD_EMAIL_TRACK_SECRET`, falling back to `NEXTAUTH_SECRET`. io sets no
  `COLD_EMAIL_TRACK_SECRET`, so production uses `NEXTAUTH_SECRET` (`docker-compose.compact.yml:153`).
  - The HMAC input `cold-reply:v1:<sendId>` contains `:`. A tracking-hash input (a bare `[a-z0-9]` cuid) and an HS256 JWT signing input
    (base64url `.` base64url) never contain `:`. So a token can't collide with either, and neither can be replayed as a token.
  - The tracking hash is also 16 hex, so the 24-hex regex rejects it outright. qa's tests cover a padded tracking hash and an HMAC over
    the prospect's address.
  - Sharing the tenant JWT key is acceptable given that separation. The cost is rotation coupling (finding 2).
- *Constant-time compare.* `timingSafeEqual` after an explicit length check (`:73-75`). Both lengths are fixed by the regex.
- *Case folding.* The address is lower-cased before matching (`:45`). Tokens are only issued for `[a-z0-9]` ids (`SEND_ID_RE`), so a
  lower-cased lookup always equals the stored id. `ColdSend.id` is Prisma 5 `cuid()`: 25 lowercase characters.
- *Parse never throws.* `parseReplyToken` is wrapped in try/catch and fails closed on a missing key. `collectAddresses` keeps strings
  only. Both regexes are anchored with bounded quantifiers, so there is no ReDoS. Tested with non-string input and a missing key.
- *Any domain, cc and `received_for`.* Accepting these opens nothing. Every path still needs a MAC only we can mint. A token holder
  could put it in To on any domain anyway, so accepting it in cc or the envelope recipient gives no new capability.
  - Side benefit: a tenant forwarder that relays to another org's token address while our own token is also present resolves to two
    sendIds, which hits `multiple_tokens` and is unmatched.
- *Reserved-address drop (AC 5).* `isReservedReplyAddress` drops any first address whose MAC verifies (domain ignored) or whose domain
  is exactly the reply domain (`:81-89`, `:108-112`). This now covers both a configured reply-to and the `fromEmail` fallback. The log
  line carries only the sendId.
  - The MAC branch is the one that matters. A non-token address at the reply domain is harmless either way, because it would only be
    unmatched.
  - Exotic spellings (quoted local part, comments) can slip past the drop, but they only re-route mail to a token the tenant already
    holds, which is no more than finding 3.

**Tenant attribution: correct.**
- The org is read only from `ColdSend` (`coldEmailInbound.ts:196`).
- Checks: recipient org = send org, recipient sequence = send sequence (`:202-208`), sequence org = recipient org (`:218-220`), and the
  ACTIVE/PENDING gate (`:209-211`). Every failure is unmatched with nothing written. The transaction writes only the rows those checks
  approved.
- The three `findUnique({ id })` calls without an org filter are acceptable here. There is no caller JWT on a webhook. The id is
  HMAC-authenticated and the org is derived from the row, then cross-checked.
- Payload `organizationId`, `org`, `sequenceId` and `recipientId` are ignored, and there is a test for it.
- *"Exactly one distinct valid token"* counts **valid** tokens only (`:182-193`). An invalid token-shaped address next to a valid one
  is ignored, and the reply goes to the valid send (tested at `coldEmailInbound.test.ts:571`). I agree with this. An invalid token can't
  redirect or block anything, and rejecting the pair would let anyone in the thread suppress a genuine reply by adding garbage.
  Two valid tokens, even from the same org, go to `multiple_tokens`. That is strict but fails safe.

**Forgery (AC 4): met.** A forged `From` with no token, a public mailbox, a pool mailbox, a tracking-hash token, an HMAC of the
address, or a token under a rotated key all end up unmatched with nothing paused. Each case is tested.

**How a third party could get a token, and the damage.** The token is in the Reply-To the prospect receives, and in the To of the
prospect's reply. It leaks to:
- anyone CC'd on that reply;
- forward-as-attachment or "show original" (inline forwards in Gmail and Outlook do not show Reply-To);
- a list archive, if the prospect address is a list that archives headers;
- mail-security gateways, and anyone with access to the prospect's mailbox.

The token names one `ColdSend`, so one recipient in one sequence of one org.
- With `stopOnReply` on, the holder can pause that recipient once. The status gate then rejects further replies.
- With `stopOnReply` off, the holder can store any number of `ColdReply` rows (subject and chosen From only, because bodies are not in
  the payload, so no Gemini cost: `coldEmailAi.ts:134`).
- Because the From is not checked (D-006), each forged reply also drives `coldReplyWorker.ts` with an attacker-chosen `fromEmail`. That
  is finding 3.

On `main` all of this needs no token at all, so the branch is a strict improvement.

**qa's open gaps.**
1. *Duplicate `email.received` for one message* (finding 4). This does not block the merge, and `main` has the same duplication,
   since both events matched by `fromEmail`. Since c366a98, the sender `fromEmail` is in the To of every reply, so the condition is "the
   sending domain has Resend receiving". Before, it was "the tenant configured a reply-to on such a domain". It must be fixed before
   CAL-031.
2. *`replyAddressFor` throws when `trackSecret` is unset.* This does not block, and it can't be reached:
   - `renderColdEmail` runs first (`coldSendWorker.ts:250`, `coldSendAdhoc.ts:238`). It always calls `unsubSecret()`
     (`coldEmailRender.ts:84`, which needs `NEXTAUTH_SECRET`) and `signTrackingHash` (`:91`, unconditional in `rewriteLinks`).
   - `trackSecret` falls back to `NEXTAUTH_SECRET`, so whenever rendering succeeds the key exists.
   - If the throw were ever reached, it happens inside the send `try` (`coldSendWorker.ts:298`, `coldSendAdhoc.ts:264`). The row is
     marked FAILED and BullMQ retries, so nothing is sent without a token. Falling back to the untokenised Reply-To would be worse,
     because replies would silently go unattributed.

**Logging: clean in new code.**
- `unmatched()` logs only the svix-id and the reason (`coldEmailInbound.ts:66`).
- The reserved-drop line logs only the sendId (`replyToken.ts:110`).
- No address, token or subject is logged. Tests assert this, including for a reserved `fromEmail` (`replyToken.test.ts`, "a reserved
  fromEmail is dropped").
- There is one pre-existing note in finding 5.

**Compliance.**
- Unsubscribe (footer link, `List-Unsubscribe`, One-Click), `isSuppressed` in both workers, `emailCompliance.ts` and the D-005
  suppression path are untouched.
- *CAN-SPAM:* header information stays accurate. From is still the tenant persona, and the Reply-To is the sender's service provider,
  so nothing is misleading. The required opt-out mechanism is the unsubscribe link, which is unchanged.
- *CASL:* the unsubscribe mechanism is unchanged.
- Since c366a98, replies (opt-outs included) keep reaching wherever they reach today. The token address is only added (finding 1,
  resolved).
- The devops change is two env pass-throughs, defaulting to empty, plus runbook text. Unset means byte-for-byte today's Reply-To.

**CAL-030 rollout order.** This branch should merge before CAL-030, as planned. Before `COLD_EMAIL_REPLY_DOMAIN` is set in production:
- CAL-025 lands (finding 2);
- the reply-domain DNS steps are done: DKIM, MX, DMARC `p=reject`.

If CAL-030 ships with the variable unset, every reply goes unmatched. That fails safe, but `stopOnReply` never fires in production. The
CAL-030 go-live checklist should list the variable as required.

## Findings

### 1. RESOLVED (was Medium, compliance / product): with no tenant reply-to, replies stopped reaching the tenant
Originally `replyToken.ts:111` at 4bc2752. When neither `personaReplyTo` nor `replyToEmail` was set, Reply-To with the domain set was
the token address alone. Replies that today go to the sender's `fromEmail` would have gone only to a Callora address with no body
stored and no forwarding.

**Resolution (D-006 update bca25f6, implementation c366a98).**
- `services/notification-service/src/lib/replyToken.ts:108`: `let first = args.configured ?? args.fromEmail ?? null;` and `:113`
  `return first ? [first, token] : token;`. With the domain set and nothing configured, Reply-To is `[sender fromEmail, token]`.
- Both workers pass the sender mailbox: `workers/coldSendWorker.ts:301` and `workers/coldSendAdhoc.ts:267`
  (`fromEmail: allocated.sender.fromEmail`).
- Domain unset is unchanged: `:106` returns `args.configured ?? undefined`, and `fromEmail` is ignored (tested).
- A configured reply-to still takes precedence. `??` falls through only on null, and the config validators reject `""`:
  `z.string().email()` at `coldEmailSequences.ts:63`, `outreachSequences.ts:31` and `coldEmailDomains.ts:207,255`.
- The reserved check now applies to whichever address comes first (`:109-112`). This includes a `fromEmail` on the reply domain or one
  that is a valid token, so AC 5 holds for the new fallback too.
- *A reserved configured reply-to gives token-only, not a fallback to `fromEmail`.* I accept this. Such a tenant had pointed their
  replies at a Callora address themselves, so token-only sends replies to the same place their own setting would have. Falling back
  would also hide the misconfiguration.
- *No new disclosure:* the sender mailbox is already the visible From.
- Tests cover nothing-configured with and without `fromEmail`, configured wins over `fromEmail`, domain unset ignores `fromEmail`, a
  reserved `fromEmail` is dropped with no address logged, and the wiring in both workers asserts `["sales@acme.test", token]`.

### 2. Low (ops): reply tokens share the tenant JWT key in production, and CAL-025 will orphan them
`docker-compose.compact.yml:153` (io has `NEXTAUTH_SECRET` and no `COLD_EMAIL_TRACK_SECRET`) and `lib/coldEmailRender.ts:29-33`.

**What's wrong.** Cryptographically sound (see above), but every reply token in production is keyed on `NEXTAUTH_SECRET`.
- When CAL-025 adds `COLD_EMAIL_TRACK_SECRET` to io, `trackSecret()` switches key. Every outstanding reply token, and every tracking
  link, stops verifying.
- Any `NEXTAUTH_SECRET` rotation for auth reasons does the same.

**Failure scenario.** The reply domain is set, a month of sequences go out, and then CAL-025 deploys. Every reply to those sends is
`invalid_token`, so `stopOnReply` silently stops working for the rest of their run.

**Fix.** Land CAL-025 **before** setting `COLD_EMAIL_REPLY_DOMAIN` in production. The runbook already says so. Make it an explicit gate
in the CAL-030 go-live list. Later, a key id in the token (`cold-reply:v2:`) would allow overlap during rotation.

### 3. Low today, Medium once CAL-031 lands: a leaked token lets the holder drive the reply worker with any From address
`services/notification-service/src/workers/coldReplyWorker.ts:165-170` (unchanged), plus `:81-96` and `:117-146`, which become live
with bodies.

**What's wrong.** D-006 deliberately does not check From against the recipient. Attribution is right, but `coldReplyClassify` then
keys the cross-channel stop on `reply.fromEmail`, which the sender controls, instead of on our recipient's email.

**Exploit.** Someone CC'd on a prospect's reply holds that send's token. They mail it repeatedly with `From:` set to other prospects of
the same org.
- Each mail marks those addresses' ACTIVE `OutreachRecipient` rows REPLIED (call outreach stops).
- With `stopOnReply` off on the cold sequence there is no limit per token.
- Once CAL-031 supplies bodies, an UNSUBSCRIBE-classified forgery suppresses an arbitrary address in that org, and an INTERESTED one
  creates Contact, Task and Deal rows for an arbitrary address.

The effect stays within one org (`reply.organizationId`, now correct), and the stop direction is the compliance-safe one. On `main`
the same is possible with no token at all, so this is not a regression.

**Fix.** Plan follow-up F-3: use the recipient's email from our row (`recipient.email`, already loaded at `:66-69`) for the outreach
match and the suppression, plus `fromEmail` too for UNSUBSCRIBE if desired. File it now. It must land before CAL-031.

### 4. Low (now more likely after c366a98): one prospect email can produce two `email.received` events
`routes/coldEmailInbound.ts:134` (idempotency is per svix-id) and `:223-249`.

**What's wrong.** If both Reply-To addresses are on Resend-receiving domains in our team, Resend may emit one event per address. Both
events carry the same `to` list and therefore the same valid token.
- With `stopOnReply` off, two `ColdReply` rows are stored and two classify jobs run. If bodies exist (CAL-031), that means double
  Gemini cost and duplicate Task/Deal rows.
- With `stopOnReply` on, sequential events are de-duplicated by the status gate. Concurrent events can both pass the gate and
  increment `totalReplied` twice.

**Re-review note.** Since c366a98 the first Reply-To address defaults to the sender's `fromEmail`. The trigger is now "the *sending*
domain has Resend receiving on", for example a pool domain set up under the old "inbound parse" runbook step, rather than only "the
tenant configured a reply-to on such a domain". The new runbook enables receiving only on the reply domain. Ops should confirm that no
sending or pool domain has Resend receiving enabled before the reply domain goes live.

**Fix (follow-up, not blocking).** De-duplicate on `data.message_id`. Either key the reply id on it when present, or add a unique
`(sendId, messageId)`. Do it before CAL-031.

### 5. Note (pre-existing, not introduced): raw error object logged
`routes/coldEmailInbound.ts:254` logs `err` in full. A Prisma validation error's message echoes the query arguments, including
`fromEmail` and `subject` from the `coldReply.create` at `:224-235`. Log `err.name` and `code` only. Can be bundled with any later
change to this file.

## Plan follow-ups to file (product-owner)
F-1 to F-5 from the plan are not yet in `docs/backlog.md`. F-3 (finding 3) and the `message_id` de-duplication (finding 4) should be
filed with "before CAL-031". CAL-030's go-live gate should list:
- CAL-025 first (finding 2);
- `COLD_EMAIL_REPLY_DOMAIN` set, with the reply domain's DNS done;
- no Resend receiving on any sending or pool domain (finding 4).

## Summary for the human
This is safe to merge. Replies are now tied to a tenant only by a 96-bit HMAC token that only Callora can mint, read from the Reply-To
address. The org comes from our own send row, cross-checked against the recipient and the sequence. A forged From address, a pool
mailbox, a tracking hash or any field in the payload can no longer pause anyone's sequence or leak a reply to another tenant.

Your decision on finding 1 is implemented correctly. Tenants with no reply-to configured now get Reply-To `[their sending mailbox,
token]`, so their replies still reach them, and with the reply domain unset nothing changes at all. Tests (274), typecheck and both
compose files are clean, no off-limits file is touched, and the branch still merges cleanly with PR #10 (CAL-039).

Before you set `COLD_EMAIL_REPLY_DOMAIN` in production:
- Make sure CAL-025 (dedicated tracking key) ships first, so switching keys doesn't orphan live reply tokens.
- Confirm no sending or pool domain has Resend receiving on, or each reply may be recorded twice.

Separately, a leaked token can still be used with a fake From to stop other prospects' outreach within that one tenant (finding 3,
fix F-3). That is much narrower than today and must be fixed before reply bodies are fetched (CAL-031).
