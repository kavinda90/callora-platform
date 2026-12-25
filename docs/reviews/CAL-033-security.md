# CAL-033 — security review

Branch `cal-033-suppression-policy` vs `origin/main` (65615fb..ecc0b19; production change fdaa936). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-033-suppression-policy.md`. Policy: D-005, D-007. Origin: `docs/reviews/CAL-038-security.md` findings 1 and 4.

**Verdict:** PASS WITH NOTES

The change narrows suppression only as far as D-005 allows, plus the missing/unknown-type default that is still open with Kavinda. CAL-038
findings 1 and 4 are fixed. I found no defect in the changed code. Finding 1 below is Medium, pre-dates this branch and is in `shared/`;
findings 2 to 4 are Low. None blocks this merge.

## Verified independently
- `npx tsc -p services/notification-service --noEmit`: exit 0 (vacuous for Prisma calls until CAL-043). `npm test -w
  @callora/notification-service`: 14 files, 686 tests pass. `npm run test:all`: 10/10 pass. No `.skip`, `.only`, `.fails` or `.todo`.
- Diff scope: three production files, tests, the plan and the backlog. No schema, migration, shared, dependency or §7 file.
- **Real Postgres.** I ran the committed route through `createApp()` over HTTP with real Svix signatures, on Postgres 17.6 with Prisma 5.22 and
  the shared soft-delete client, in a scratch cluster I created and removed. Migrations were applied with only the pgvector parts stubbed. The
  secret came from the env backend, and Redis was unreachable on purpose. The precedence matrix, the `undefined` org and the org
  complaint/bounce create race called the helper directly, because the route can't produce those inputs. 106 checks passed. In earlier runs the
  first campaign check failed because it counted the audit warning in finding 1; one more failed on a Redis error that my filter missed. I
  fixed only the harness for these.

## What still suppresses
- **Permanent bounces.** `Permanent`, `permanent` and `PERMANENT` gave the org suppression, `EmailLog` BOUNCED, one counter increment and, for
  cold sends, a stopped recipient and one 2-point penalty. Resend's documented example (`Permanent` / `Suppressed`) with no matching row gave a
  global row, as did a payload with no message id and `to` as a plain string.
- **Complaints** never reach the classifier (`resendWebhook.ts:78` runs it only for `email.bounced`). A complaint carrying a `Transient` bounce
  object still wrote a global COMPLAINED row and stopped the recipient.
- **Real payloads that could be missed.** Resend documents `Permanent`, `Transient` and `Undetermined`, and `Temporary` in the webhook
  reference (pages read 2026-12-25). All are recognised, and I found no documented payload that is not. A permanent bounce would be missed only
  if `data.bounce` or its `type` were absent, renamed or changed. No live payload has been checked.

## What no longer has any effect
- For cold and campaign sends, each with an `EmailLog`: `Transient`, `Temporary`, `Undetermined`, mixed case, no `bounce`, null type, unknown
  strings, an object, and `delivery_delayed`. Every row I compared (send, recipient, sequence or campaign, domain, log, suppression) was
  identical before and after. The response was 200 and the event was marked processed.
- A permanent bounce afterwards applied in full, once. A temporary one after a permanent one changed nothing.

## Precedence and concurrency
- **The reason filter is in the UPDATE.** From the server log:
  `UPDATE "EmailSuppression" SET "reason" = $1, "source" = $2 WHERE ("email" = $3 AND "organizationId" = $4 AND "reason" IN ($5,$6))`, with
  `IS NULL` for global rows. A bounce passes `BOUNCED, MANUAL`. This closes the residual risk named in the plan.
- **Complaint or opt-out against a bounce, org and global rows.** I held an uncommitted COMPLAINED or UNSUBSCRIBED update, sent the bounce,
  saw it waiting on the row lock, then committed. The stronger reason and its source stayed in all four cases. For the create race, an
  uncommitted opt-out made the bounce take the P2002 path, and the opt-out stayed.
- 40 rounds of one complaint and two bounces fired together (global) always left a COMPLAINED row. 30 org create races left one row, COMPLAINED.
- All 48 combinations of stored reason (including `LEGACY` and lower-case `complained`), new reason and org/global row were correct, and rows
  of other orgs for the same address were untouched.
- **No deletes** of suppressions in the changed code or in the server log. The other writers of UNSUBSCRIBED (`emailCompliance.ts:41`,
  `coldReplyWorker.ts:82`) write org rows, which nothing marks COMPLAINED today.
- **Undefined org** is normalised at entry. An undefined org with an org-a row present wrote a global row and left org-a's alone.

## P2003 fallback
- **qa's concern does not apply today.** The `try` (`suppression.ts:71`) covers `findFirst`, `updateMany` and `create` on `EmailSuppression`
  only. A read can't raise a foreign-key error. The update sets only `reason` and `source`, and nothing references this table. So only `create`
  can raise P2003, on its one foreign key. No trigger exists on the table. The comment asks for a narrower check if a second key is added.
- **It can't widen a live org's suppression.** The error needs the organisation row to be missing. A real one had code `P2003` and
  `field_name: "EmailSuppression_organizationId_fkey (index)"`.
- A deleted org, both never-existing and really deleted with its cascade: 200, one global row, cold outcomes applied, one warning, and no second
  row on redelivery. An existing global COMPLAINED row was kept.
- **Other errors are not hidden.** Errors I forced with triggers (an out-of-memory error on the suppression insert, and SQLSTATE 23503 on
  `EmailLog` and `ColdSequence` updates) gave 500, no global row, an unprocessed event and no cold outcome. The same svix-id then applied
  everything once, and a third delivery was reported idempotent.

## CAL-038, CAL-039 and idempotency
- Attribution is unchanged. Conflicting owners gave a global row and an untouched `EmailLog`; a forged `organizationId` in the payload and tags
  was ignored.
- 8 concurrent deliveries with different ids plus 8 with one id: one count, one penalty, one row, all 200.
- The early return (`resendWebhook.ts:86-92`) comes after the signature check and the `processedAt` check, and sets `processedAt`. If that write
  fails, the event returns 500 and is retried. Replaying a temporary bounce was idempotent. Raw-body ordering is unchanged; a bad signature got 400.

## Logging
- The bounce warning holds the event id, `missing` or `unknown`, and a value only if it is 1 to 32 ASCII letters. A type containing a newline,
  a forged log line, an address and an escape code was not echoed, nor was `"Weird\n"`. The event id comes from a signed header.
- The fallback warning holds org id, reason and source only. No address, payload or secret appeared in either.

## Findings
**1. Medium (pre-existing, not from this branch; not on the backlog): secret access is never audited.** `shared/src/secrets/audit.ts:37-45`
writes `backend` and `errorMessage`, but the `KeyAccessLog` model has only `service`, `keyName`, `fetchedAt` and `success`
(`shared/src/prisma/schema.prisma`). Prisma rejects every write (`Unknown argument backend`), the error becomes a `console.warn`, and no row is
stored. I saw the error on the webhook secret fetch and counted 0 rows after a full run. Scenario: a vendor key leaks, and the log that
CLAUDE.md rule 2 relies on to show which service read it is empty. Typechecks miss it because of the cast at `:27`. Fix: add the two columns in a
new migration, or drop the two fields, and add a test against the real client. File it, and fix it before go-live.

**2. Low (new, accepted trade-off): bounce suppression can stop with only a warning.** `resendWebhook.ts:78-86`. If Resend drops or renames
the type, every permanent bounce is ignored, answered with 200 and marked processed, so Resend won't resend it. The payload is not stored
either. Fix, in CAL-030: check a real payload (below) and alert on `unrecognised bounce type`.

**3. Low (pre-existing; plan F-2): a tenant's delete can remove a row that became stronger.** `services/calling-service/src/routes/compliance.ts:220-231`
checks for MANUAL, then deletes by id alone. Scenario: a one-click opt-out or a permanent bounce upgrades the row between the two statements, and
the delete removes the opt-out. No code writes MANUAL rows today, so it is not reachable yet. Fix: `deleteMany` with `id`, `organizationId` and
`reason: "MANUAL"`, before any feature creates MANUAL rows.

**4. Low (pre-existing): raw error logging** at `resendWebhook.ts:217`, which was CAL-038 finding 5 and is still open. Log the name and code
only. CAL-048 covers the same problem but names only `coldEmailInbound.ts`, so add this line to it.

## Missing or unknown bounce types: recommendation for Kavinda
**Keep the default: do not suppress, and log a warning.** A wrong suppression can't be undone by the tenant, a bounce is not an opt-out, and
Resend keeps its own account-wide list of hard bounces, so mail sent through Resend to a dead address is stopped there anyway. The argument
against it: Resend describes `email.bounced` as "permanently rejected", so a bounce with no type is more likely permanent than not. This
default is therefore only safe with the payload check and the alert in finding 2.

## `email.suppressed`
Resend sends this when its own account-level list blocks a message. We answer 200 and change nothing (confirmed).
- **It does not need handling before CAL-030.** No mail reaches the recipient, so no complaint or opt-out is breached. Resend also offers the
  list through its API with an origin (`bounce`, `complaint`, `manual`), so nothing is lost by adding it later.
- **It is worth a backlog item, Low to Medium, before paying customers use cold email.** Resend's list covers our whole account. After org A's hard bounce or
  complaint, org B's mail to that address is dropped too. For a bounce, D-007 leaves B unsuppressed on our side, so B's `ColdSend` stays SENT, the
  sequence goes on, and each step is counted and charged as an email (`coldSendWorker.ts:170`, `:365`). Kavinda should also know that D-007's "one
  tenant's bounce can't block another tenant's contacts" holds in our database but not for mail sent through one shared Resend account.
- When built: stop the recipient, apply no domain penalty, and attribute by message id as for bounces. The event doesn't say whether the origin
  was a bounce or a complaint, so look it up before choosing a reason. Don't write BOUNCED blindly.

## Before CAL-030
1. From this item: send to `bounced@resend.dev` and `complained@resend.dev` through the production account. Each must create a suppression, and
   the unrecognised-type warning must not appear. Alert on that warning.
2. The existing blockers stand: CAL-053, CAL-054, CAL-055 and CAL-056. CAL-055 matters slightly more now, because a deleted org's bounce becomes a
   global row that every tenant can read, and a global BOUNCED duplicate can sit unmasked beside a masked COMPLAINED row.
3. Finding 1 should be fixed before go-live. It does not depend on webhook routing.

## Not verified
- A live Resend delivery or a real payload. The shapes come from Resend's public documentation.
- BullMQ and tenant webhook delivery, and the send workers against Postgres. I read `coldSendWorker.ts` for the `email.suppressed` assessment only.
- The compact production bundles (CAL-030) and behaviour under production load.

Accepted and not counted as findings: unsubscribe events write no suppression, because Resend documents no such event. Simultaneous creates can
leave duplicate global rows: all 20 rounds that started without a row did. One was always COMPLAINED, and mail stays blocked.

## Summary for the human
CAL-033 is safe to merge. Only permanent bounces and spam complaints now block an address, and temporary problems change nothing. On a real
Postgres database, a complaint or opt-out was never overwritten by a bounce, even when both arrived at the same moment, and a bounce for a deleted
organisation now blocks the address instead of failing forever. If Resend ever sends a bounce without a recognised type, we ignore it and log a
warning. I recommend keeping that, provided CAL-030 checks a real bounce and sets an alert on the warning. Resend's `email.suppressed` event can
wait until after CAL-030 but deserves a backlog item, because customers would be charged for mail Resend drops. While testing I also found an older
problem outside this change: the log that should record every access to vendor keys has never been written. It should be fixed before go-live.
