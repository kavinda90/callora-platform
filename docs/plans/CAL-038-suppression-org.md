# CAL-038 — Attribute outbound Resend events to the org that sent the message

needs-approval: yes (approved by Kavinda 2026-12-24) · type: compliance · owner: backend-dev · services: notification

## Spec

**Problem.** `services/notification-service/src/routes/resendWebhook.ts` decides which tenant an outbound event belongs to from
`EmailLog` alone (`:77-89`). It looks for `EmailLog.providerMessageId`, and when that finds nothing it takes the newest `EmailLog`
for the recipient address **in any org**. The fallback is the normal path:
- The only `EmailLog` write with a message id stores nodemailer's SMTP `Message-ID` (`lib/email.ts:161`, `:168-177`), not a Resend id.
- Cold sends record the Resend id on `ColdSend` (`workers/coldSendWorker.ts:343`, `workers/coldSendAdhoc.ts:303`).
- Campaign sends record it on `EmailSend` (`workers/emailCampaignWorker.ts:250`).

`ColdSend` and `EmailSend` are read only afterwards (`:124-141`). So an org that merely emailed the same person gets:
- the `BOUNCED` suppression, while the org that sent the message gets none (`:91-99`)
- its `EmailLog` row changed to BOUNCED, COMPLAINED or DELIVERED (`:100-102`, `:112-117`)
- `EMAIL_OPENED` / `EMAIL_CLICKED` events carrying the recipient address and the message id (`:180-189`), a cross-tenant leak

Source: CAL-027 security review finding 2 (F9, High).

**User story.** As a tenant, events about my emails affect only my data and reach only me, and another tenant's emails never
change my suppression list, logs or webhooks.

**Attribution rule.** The *matching rows* are all rows in `ColdSend`, `EmailSend` and `EmailLog` whose `providerMessageId` equals the
event's message id (`data.email_id`, `data.id` or `data.message_id`, as today at `:74-75`). The recipient address is never used to
find a row or an org. Each event falls into one of four cases:

| Case | When |
|---|---|
| Org | the matching rows hold exactly one distinct `organizationId`, and it is not null |
| Platform | matching rows exist and every `organizationId` is null (only `EmailLog` can be). No code writes such a row with a message id today; the case is kept as a safe default |
| Unmatched | no matching row, or the event has no message id |
| Conflicting | the matching rows hold more than one distinct `organizationId` (null counts as a value) |

| Case | Bounce suppression | Complaint suppression | `EmailLog` status | Tenant open / click event |
|---|---|---|---|---|
| Org | that org | global | matching rows updated | to that org, unless a `ColdSend` matched |
| Platform | global | global | matching rows updated | none |
| Unmatched | global | global | none | none |
| Conflicting | global | global | none | none |

"Bounce" means every event type that suppresses as a bounce today (`email.bounced` and `email.delivery_delayed`, `:91`). Which types
suppress is unchanged.

The conflicting case can't happen in normal operation, since each table's rows come from a different send. It fails toward the
widest suppression and the least disclosure, and is logged.

**Cold sends emit no tenant open or click events**, as today: the cold branch returns (`:136`) before the emit (`:180`). Adding
them would be a new feature.

**Acceptance criteria**

Each is checked by a test in `services/notification-service/src/__tests__/resendWebhook.test.ts` unless it says otherwise.

1. Org-b has a `ColdSend` with the event's message id and org-a has a newer `EmailLog` for the same address. `email.bounced` writes
   exactly one suppression, `(address, org-b, BOUNCED)`. Org-a's `EmailLog` is unchanged and nothing is written for org-a.
2. The same setup with an `EmailSend` owned by org-b in place of the `ColdSend` gives the same result.
3. With an `EmailSend` owned by org-b, `email.opened` and `email.clicked` each call `emitTenantEvent` once, for org-b, with the
   `EmailSend` address and the message id. This holds whether or not any `EmailLog` exists for the address.
4. With a `ColdSend` match, `email.opened` and `email.clicked` call `emitTenantEvent` for no org.
5. With only an `EmailLog` matched by message id and owned by org-1, behaviour is as today: org-1 suppression on bounce, status
   update on that row, open and click events to org-1.
6. The address that is suppressed, and sent in a tenant event, comes from the matched row (`ColdSend.email`, then `EmailSend.email`,
   then `EmailLog.recipient`), lower-cased, even when `data.to` differs. When unmatched or conflicting it is `data.to[0]`. With no
   address at all, no suppression is written and the response is 200.
7. Unmatched `email.bounced`, both with an unknown message id and with no message id, while org-a has an `EmailLog` for the address:
   one global suppression (`organizationId: null`, BOUNCED), no `EmailLog` change, no tenant event, 200, event marked processed.
8. Unmatched `email.delivered`, `email.opened` and `email.clicked` in the same setup write nothing except the
   `ResendWebhookEvent` row and emit nothing.
9. `email.complained` writes a global suppression in all four cases and never an org-scoped one. In the Org case the matching
   `EmailLog` rows are set to COMPLAINED.
10. Platform case (`EmailLog` with `organizationId: null` matched by message id): bounce writes a global suppression, the row's
    status is updated, no tenant event is emitted.
11. Conflicting case (`ColdSend` in org-b and `EmailLog` in org-a with the same message id): bounce writes a global suppression,
    no `EmailLog` changes, no tenant event, and one error is logged that contains no email address and no secret.
12. No org id from the payload is ever used: a payload naming another org in `data` or at the top level changes none of the above.
13. No suppression call ever receives `organizationId: undefined`. A global row is written only through `organizationId: null`.
14. A failure in any ownership lookup returns 500, writes no suppression or `EmailLog` change, and leaves the event unprocessed
    (the `ResendWebhookEvent` row exists, with `processedAt` unset).
    Redelivery with the same `svix-id` then gives the normal result.
15. The `ColdSend` and `EmailSend` outcome handling is unchanged: CAL-039's transaction and the legacy campaign stamps and counters
    still apply to the matched row in every case. If both tables match, only the `ColdSend` is handled, as today. All CAL-039 tests
    still pass.
16. The two F9 `it.fails` tests (`resendWebhook.test.ts:423`, `:429`) become passing `it`, with their assertions unchanged.
    Fixtures may gain the columns real rows always have (`ColdSend.organizationId`, `ColdSend.email`).
17. The test at `:337-341` expects the old address fallback. It is changed to expect the Unmatched result (criterion 7).
18. No schema change and no new dependency. `npx tsc -p services/notification-service --noEmit` and
    `npm test -w @callora/notification-service` pass.

**Behaviour changes to expect**
- **A matched cold-send bounce is now scoped to the sender.** Today it is usually global, because no `EmailLog` exists for the
  address. After this item other tenants are not blocked by it. This is the intended F9 fix (see the open question).
- Events for SMTP mail are Unmatched. `sendTenantEmail` (automations) stores the SMTP id, not the Resend id, and `sendEmail`
  (transactional mail, campaign test sends) stores no id at all. Their `EmailLog` status is no longer updated by guesswork, and their
  bounces suppress globally. For automation mail this is wider than today, when the address fallback usually found the org's own log.
- Campaign opens and clicks will reach the sending org reliably. Delivery to the tenant's endpoint still depends on CAL-037.
- A webhook can arrive before the send worker has saved the message id. It is then Unmatched: a bounce still suppresses
  (globally), but that send's stats, and for a cold send the domain penalty, are not recorded. Those are lost today too.

**Out of scope**
- Which event types suppress (CAL-033 / D-005).
- Status ordering (CAL-044) and domain cooldown (CAL-042).
- Tenant open or click events for cold sends.
- Making the legacy `EmailSend` branch retry-safe.
- Production routing of the webhook (CAL-030) and BullMQ job ids (CAL-037).
- Null-org suppression fixes in other files (CAL-034, CAL-035).
- Repairing rows already written for the wrong org. The product is not live.

**Compliance / security notes**
- Tenant isolation (CLAUDE.md rule 1): the org comes only from our own rows, found by the message id in a Svix-signed event.
- Suppression (rule 5): every bounce or complaint with an address still writes a suppression. It is narrowed only when we know
  which single org sent the message. Complaints stay global.
- Rule 6: signature check, `svix-id` idempotency and raw-body mounting are unchanged.
- Global suppression rows are listed to every tenant, and BOUNCED addresses are not masked
  (`services/calling-service/src/routes/compliance.ts:193-209`). This already happens today. This item creates no
  global bounce row for a message we can attribute to one org, but bounces of automation mail, which can't be attributed, become
  global and so visible to every tenant (follow-up F-3 in the plan).
- `EmailLog.providerMessageId` is neither unique nor indexed (`schema.prisma:269-283`), so the lookup must consider every row that
  matches, not only the first.
- Blocks CAL-030, and must land before CAL-037.

**Open question for Kavinda**
- Should a permanent bounce on an attributed send also add a global suppression? A dead mailbox is dead for every tenant, and a
  second tenant mailing it costs deliverability. Against that, one tenant's event would block the address for all, and the address
  would show unmasked in every tenant's suppression list. **Default in this spec: no, sender's org only**, which matches the route's
  existing policy for attributed bounces and the pinned F9 test. A bounce is not an opt-out, so no consent rule depends on the
  answer. A "yes" can be added later without a schema change, and it would revise criteria 1, 2 and 16.

## Technical plan

### Approach
Do all ownership lookups first, decide the attribution once, then write. A new `src/lib/resendAttribution.ts` holds two functions, split
the same way as `lib/coldSendEvents.ts` (CAL-039). `findOwningRows` reads our rows by `providerMessageId`. `attributeResendEvent` is pure:
it maps (rows, `data.to[0]`) to one of the four cases, an org and an address. The route replaces `:77-89` with those two calls, uses the
result for suppression, `EmailLog` status and the tenant event, and passes the same `coldSend` / `emailSend` rows to the existing branches
instead of querying again at `:125` and `:139`. `upsertSuppression`, `planColdSendEvent`, `applyColdSendPlan` and `emitTenantEvent` are
reused unchanged.

### Do the send paths honour an org-scoped suppression? Yes, so nothing extra has to be fixed here
This item turns most cold-send bounces from global into org-scoped rows, so every path must check the sending org's rows. No path checks
only global rows. The shared check is `isSuppressed` (`lib/email.ts:56-70`): lower-cased address, `OR: [{ organizationId }, { organizationId: null }]`.

| Path | Check | Org source |
|---|---|---|
| Cold sequence send | `workers/coldSendWorker.ts:101`, before sender allocation, quota and Resend | job `organizationId` = `ColdRecipient.organizationId` (`coldSequenceTickWorker.ts`), the value also stored on `ColdSend` |
| Outreach EMAIL step | `workers/coldSendAdhoc.ts:156` | `OutreachRecipient.organizationId` (`outreachOrchestratorWorker.ts`), also stored on `ColdSend` |
| Cold enrolment (JSON, CSV) | `routes/coldEmailSequences.ts:333`, `:428` | JWT org |
| Campaign | `workers/emailCampaignWorker.ts:64`, at dispatch only | job org |
| Campaign lists (JSON, CSV) | `routes/emailMarketing.ts:624`, `:797` | JWT org |
| Automation | `lib/email.ts:96` through `sendTenantEmail` (`workers/emailAutomationWorker.ts:89`) | run org |

Outreach enrolment (`routes/outreachSequences.ts:227`) has no check, but nothing is mailed without the check at send time.

These gaps exist today. They treat global and org rows the same, so **this change does not make them worse**; they are follow-ups:
- Two paths check no suppression at all because they use plain `sendEmail` (`lib/email.ts:33`): `/internal/send-email`
  (`routes/send.ts:132`), which calling-service also uses to email **prospects** after a call
  (`services/calling-service/src/services/callTools.ts:478`), and the campaign test send (`routes/emailMarketing.ts:389`).
- `sendTenantEmail` sends anyway when the suppression lookup throws (`lib/email.ts:115-117`).
- Campaign batches are not re-checked between dispatch and send.

The new org rows can't be removed by the tenant: `DELETE /suppressions/:id` refuses every reason except MANUAL
(`services/calling-service/src/routes/compliance.ts:224-230`), and no code writes MANUAL rows.

### Decisions
- **Pure helper: yes.** The four cases, the address order and the overflow rule are a decision table that is cheap to test without HTTP.
  The outcome-per-event-type part stays in the route, because CAL-033 changes it next and it is only a few lines.
- **`EmailLog` lookup cost.** `EmailLog.providerMessageId` has no index, so each lookup is a sequential scan. This is not new: `:78`
  already does it, and since SMTP ids never equal Resend ids it nearly always misses and reads the whole table. `findMany` costs the same on a miss. Bounds:
  1. Run it only for the six types that use the result (`email.bounced`, `delivery_delayed`, `complained`, `delivered`, `opened`,
     `clicked`). `email.sent` and unsubscribe events skip it, which removes one scan per message sent.
  2. `select` three columns and `take: MAX_EMAIL_LOG_MATCHES + 1` (20 + 1). Above 20 the case is Conflicting: we have not seen every
     row, so we suppress globally and disclose nothing. Normal is 0 or 1 row.
  3. Update by the ids already read, not by `providerMessageId`, so there is no second scan.

  Rejected: adding `recipient` to the filter to use its index (the spec forbids it, and it would miss rows when `data.to` differs), a
  `createdAt` window (no index on `createdAt` alone, so no saving), and skipping the lookup when a `ColdSend` matched (breaks criterion 11).
  An index is worth adding before CAL-030 sends real traffic: see follow-up F-1.
- **Sequential lookups, indexed ones first** (`coldSend`, `emailSend`, `emailLog`). One pool connection at a time, given the pool
  pressure noted in CAL-047.
- **All lookups before any outcome write.** Only the `ResendWebhookEvent` upsert (`:66`) comes earlier, and `processedAt` stays unset.
  The write order after that is unchanged: suppression, `EmailLog`, cold transaction or `EmailSend` branch, tenant event, `processedAt`.
- **Retry with the same `svix-id` converges.** Failure at each step, then redelivery:

  | Fails at | State left | Retry |
  |---|---|---|
  | a lookup | nothing written | normal result |
  | suppression or `EmailLog` write | none, or the suppression only | same key and same value written again |
  | cold transaction | suppression and `EmailLog` done, cold outcomes rolled back | both rewritten with the same values, cold outcomes applied once by the CAL-039 guard |
  | `EmailSend` update | as above, no stamp | stamp and counter applied |
  | `EmailCampaign` counter | stamp kept, **counter lost** | not repaired. Existing defect, out of scope per the spec |
  | `processedAt` | everything done | no second count. An open or click event is emitted again, as today |

  If the worker saved the message id between two attempts, the first may write a global row and the second an org row. Both stay. That
  is the safe direction.
- **Webhook before the message id is saved: accept the global suppression.** For cold sends the gap is one statement
  (`coldSendWorker.ts:320-330`). For campaigns it is longer: up to 100 `EmailSend` rows are created one by one after `batch.send`
  (`emailCampaignWorker.ts:241-256`). Mail still stops, because every path above also checks global rows: the next cold step is SKIPPED and
  the recipient set to UNSUBSCRIBED (`coldSendWorker.ts:101-120`). What is lost is the stamp, the counter and the domain penalty, as today.
  Returning 5xx so Svix retries is rejected: SMTP mail is always Unmatched, so those events would fail for the whole retry period and could
  get the endpoint disabled. The better fix is a send-id tag at send time (follow-up F-2), which needs worker changes.
- **Precedence.** When a `ColdSend` matches, the cold branch handles the event and returns, even if an `EmailSend` also matched, as today.
- **Types.** `prisma` is `any` in services until CAL-043, so tsc will not catch a misspelt column. Annotate the lookup results with the
  interfaces below and check field names against `schema.prisma:269`, `:741`, `:2073`.

**Contract** (qa can write the helper tests against this while backend-dev builds):
```ts
// services/notification-service/src/lib/resendAttribution.ts
export interface MatchedColdSend extends ColdSendRow { organizationId: string; email: string }
export interface MatchedEmailSend {
  id: string; campaignId: string; organizationId: string; email: string;
  deliveredAt: Date | null; openedAt: Date | null; clickedAt: Date | null;
  bouncedAt: Date | null; complainedAt: Date | null; unsubscribedAt: Date | null;
}
export interface MatchedEmailLog { id: string; organizationId: string | null; recipient: string }
export interface OwningRows {
  coldSend: MatchedColdSend | null;
  emailSend: MatchedEmailSend | null;
  emailLogs: MatchedEmailLog[]; // oldest first
}
export interface Attribution {
  kind: "org" | "platform" | "unmatched" | "conflicting";
  organizationId: string | null; // non-null only when kind is "org"; never undefined
  address: string;               // lower-cased; "" when there is none
}
export const MAX_EMAIL_LOG_MATCHES = 20;
/** Reads only. No message id: returns empty rows without querying. */
export async function findOwningRows(providerMessageId: string | undefined, type: string): Promise<OwningRows>;
/** Pure. */
export function attributeResendEvent(rows: OwningRows, payloadTo: string | undefined): Attribution;
```
Rules for `attributeResendEvent`: collect `organizationId ?? null` from every row. No rows is `unmatched`. More than
`MAX_EMAIL_LOG_MATCHES` logs, or more than one distinct value, is `conflicting`. One non-null value is `org`; only null is `platform`.
For `org` and `platform` the address is the first non-empty of `coldSend.email`, `emailSend.email`, `emailLogs[0].recipient`, then
`payloadTo`. For the other two it is `payloadTo`.

### Changes by owner

**backend-dev, notification-service** (only these two files; no tests). The worktree has no `node_modules`: run `npm ci`,
`npm run prisma:generate -w @callora/shared` and `npm run build -w @callora/shared` first, and do not commit regenerated Prisma files.
- [ ] `services/notification-service/src/lib/resendAttribution.ts` (new): the contract above. Header comment: the org comes only from our
  own rows, never from the payload or the recipient address.
- [ ] `services/notification-service/src/routes/resendWebhook.ts`:
  1. Replace `:77-89` with `findOwningRows(providerMessageId, type)` and `attributeResendEvent(rows, asString(firstTo))`.
  2. If `conflicting`, one `console.error` with the event id (`email:<svix-id>`), the event type and the match count per table. No address, no
     payload, no message id.
  3. Bounce (`:91-102`): `organizationId: owner.organizationId`, `email: owner.address`. Complaint (`:103-114`): stays
     `organizationId: null`, with `owner.address`. Skip when the address is empty. Leave the type conditions as they are (CAL-033).
  4. `EmailLog` status (`:100`, `:112`, `:115`): for `org` and `platform` only, and only when there are ids, one
     `emailLog.updateMany({ where: { id: { in: ids } }, data: { status } })`.
  5. Cold branch (`:124-137`) and `EmailSend` branch (`:139-177`): use `rows.coldSend` and `rows.emailSend`; delete both `findUnique`
     calls. Everything else in them stays as is.
  6. Tenant event (`:180-189`): emit when `owner.organizationId` is set, with `recipient: owner.address`. It stays after the cold return.
- [ ] `npx tsc -p services/notification-service --noEmit` clean.

**qa** (may touch only `services/notification-service/src/__tests__/**`)
- [ ] `helpers/fakePrisma.ts`: add `OR` to `matches()` (true when any branch matches), needed to run the real `isSuppressed`. Today `OR` is
  read as a column name and never matches. `findMany`, `updateMany` and `in` already work. `take` and `select` are ignored by the fake, so
  test the overflow rule on the pure helper and assert `take` on the call arguments.
- [ ] `resendAttribution.test.ts` (new), `resendWebhook.test.ts`, `coldSendReplyTo.test.ts` (or a new worker test file with the same mocks): see below.
- [ ] Existing tests in `resendWebhook.test.ts`:
  - `:423`, `:429`: remove `.fails` and the two BUG comments, and update the comment at `:404-406`. Assertions unchanged. Add `email` to the
    `cs-b` seed (`:410`).
  - `:337-341`: rename, and expect the Unmatched result (criterion 7).
  - `seedAll` in `cold-send events` (`:441`) and the `cs-a` row in the cross-tenant test: add `organizationId` and `email`. Without them
    the tests still pass, but as Platform, a case a real `ColdSend` can't be in.

**security-reviewer**: `docs/reviews/CAL-038-security.md`. Focus on the attribution rule, the conflicting case and the send-path table.

### Schema
None.

### Cross-cutting checks
- **Tenant scoping (rule 1):** the point of the item. The three lookups are cross-org by design, because the caller is Resend and has no
  org; the org is read from the rows they return. Every write uses that org or ids from those rows.
- **Suppression (rule 5, CASL):** every bounce or complaint with an address still writes a row. Verified above that org rows are honoured.
- **Webhook signature and idempotency (rule 6):** unchanged.
- **`getSecret()`:** unchanged. **Quota and spend cap, audit log, call-side DNC/consent:** not applicable.
- **`shared/`:** untouched.

### Tests required (qa)
Numbers in brackets are the acceptance criteria. Route tests go in `resendWebhook.test.ts`.
1. [1] `ColdSend` org-b plus newer `EmailLog` org-a, bounce: one suppression, org-b; org-a's row unchanged. Same with `delivery_delayed`.
2. [2] The same with `EmailSend` org-b.
3. [3] `EmailSend` org-b, opened and clicked, with and without an org-a `EmailLog`: one emit each, org-b, `EmailSend.email`.
4. [4] `ColdSend` match, opened and clicked: no emit at all.
5. [5] `EmailLog` only, matched by id: suppression, status and events to org-1. Two matching logs in org-1: both updated.
6. [6] `data.to` differs from the row, for each of the three tables, mixed case in the row. No address anywhere: 200, no suppression.
7. [7, 17] Unmatched bounce with an unknown id, and with no id at all, while org-a has a log for the address. With no id, assert that none
   of the three lookups is called (an `undefined` filter would match every row).
8. [8] Unmatched delivered, opened, clicked: `fakeDb.writes()` contains only `resendWebhookEvent` writes, and no emit.
9. [9] Complaint in all four cases: one global row. Org case: the matching logs become COMPLAINED.
10. [10] Platform: bounce writes a global row, status updated; opened emits nothing.
11. [11] Conflicting: `ColdSend` org-b with `EmailLog` org-a, and `EmailLog` org-a with `EmailLog` null. Global row, no log change, no
    emit, one `console.error` without the address or the secret. The `ColdSend` outcome still applies [15].
12. [12] **Cross-tenant negative:** repeat test 1 and one opened event with `organizationId`, `orgId` and `tags` naming org-a in `data`
    and at the top level. Nothing changes for org-a.
13. [13] In every case, no `emailSuppression` call has `organizationId` undefined.
14. [14] `it.each` over `coldSend.findUnique`, `emailSend.findUnique`, `emailLog.findMany` failing once: 500, no suppression, no
    `EmailLog` change, no cold outcome, `processedAt` unset. Retry with the same `svix-id`: normal result.
15. [15] Convergence: org-b `ColdSend`, `coldSequence.update` fails once. After the retry there is one org-b suppression, `totalBounced` 1
    and one penalty. Legacy `EmailSend`: delivered, opened and bounced each stamp the row and count once (no such tests exist today).
16. No double query: one bounce calls `coldSend.findUnique` once, and `email.sent` does not call `emailLog.findMany`.
17. **Legal control, end to end:** after test 1, the real `isSuppressed(address, "org-b")` is suppressed and `(address, "org-a")` is not.
    After an Unmatched bounce, both are suppressed.
18. **Legal control, workers:** with `isSuppressed` returning suppressed, `coldSendDispatch` writes SKIPPED and `dispatchAdhocColdSend` returns
    `suppressed:…`; neither calls `sendResendEmail`, and both pass the sending org to `isSuppressed`. No test covers this today.
19. Helper (`resendAttribution.test.ts`): the case table, the address order and lower-casing, `organizationId: undefined` normalised to
    null, 20 logs in one org is `org`, 21 is `conflicting`, `take: 21` on the query.
20. [16, 18] The two F9 tests pass as `it`; the whole suite and tsc pass.

### Risks & rollback
- **Other tenants can now mail an address that hard-bounced for one tenant.** Intended, see the open question. On platform-pool domains
  this costs shared reputation. It is not a consent issue.
- **More global rows from automation mail.** See "Behaviour changes to expect" and follow-up F-3.
- **A failing lookup now delays the suppression.** Today a failing `ColdSend` lookup happens after the suppression is written. Now nothing is
  written until a retry succeeds. The alternative is a guess at the org, and Svix retries.
- **`EmailLog` scan at volume.** It could become slow, and a lookup that times out returns 500 for every event. Not a concern before go-live; F-1 removes it.
- **The fake is not Postgres.** Low risk here: the queries are plain equality lookups and writes by id.
- **Rollback:** revert the PR. No schema or data change. Reverting restores the cross-tenant bug, so CAL-030 and CAL-037 must not ship
  without this item. Org-scoped rows already written stay valid.

### Order
1. In parallel: backend-dev (helper and route); qa on the `OR` operator, helper tests and worker tests (18).
2. qa route tests, after backend-dev.
3. security-reviewer, then PR (human merges).

CAL-033 next edits only the suppression condition and `coldSendEvents.ts`; CAL-042 and CAL-044 edit `coldSendEvents.ts`, which this item leaves alone.

### Proposed follow-ups (for the product-owner; not in this item)
- **F-1 (db-migration, before CAL-030):** add `@@index([providerMessageId])` to `EmailLog`. Additive.
- **F-2 (backend-dev, Low):** add the `ColdSend` id as a Resend tag at send time and use it when the message id is not found. Closes the race
  for cold sends. The webhook must still read the org from our row, not from the tag.
- **F-3 (backend-dev, Medium, before CAL-030):** mask the address of every global row in the tenant suppression list
  (`services/calling-service/src/routes/compliance.ts:204`). Only COMPLAINED is masked today, so a global BOUNCED row shows one tenant's
  recipient to all tenants.
- **F-4 (backend-dev, Medium, compliance):** check suppression for prospect mail sent through `/internal/send-email` (follow-up email from a
  call) and for the campaign test send, and make `sendTenantEmail` fail closed when the check throws.
- **F-5 (backend-dev, Low):** `upsertSuppression` overwrites the reason, so a late bounce turns UNSUBSCRIBED into BOUNCED and loses the
  opt-out record, and turns a global COMPLAINED row into an unmasked BOUNCED one. Mail stays blocked either way. Decide a precedence with CAL-033.
- **F-6 (backend-dev, Low):** `resendWebhook.ts:198` logs the raw error, which can contain an address. Add it to CAL-048.
- **For the CAL-033 spec:** unsubscribe events stop one cold recipient but write no suppression (`lib/coldSendEvents.ts:101-111`).

## Log
- 2026-12-24 product-owner: spec
- 2026-12-24 architect: technical plan
- 2026-12-24 backend-dev: resendAttribution helper and resendWebhook attribution by message id (7c9e546)
- 2026-12-24 qa: CAL-038 test list (route, helper, end-to-end suppression, cold-send worker checks; F9 it.fails now pass); 41 mutations, none survived (e8bc4f8)
- 2026-12-24 security-reviewer: PASS WITH NOTES (docs/reviews/CAL-038-security.md); findings to be filed as backlog items
