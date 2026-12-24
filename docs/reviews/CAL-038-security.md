# CAL-038 — security review

Branch `cal-038-suppression-org` vs `origin/main` (commits 15ad6ce..0d26e5e; production change 7c9e546). Reviewer: security-reviewer · 2026-12-24
Plan: `docs/plans/CAL-038-suppression-org.md`. Origin: `docs/reviews/CAL-027-security.md` finding 2 (F9, High).

**Verdict:** PASS WITH NOTES

F9 is fixed. An outbound event can no longer write another org's suppression or `EmailLog`, or reach another org's webhook. No finding
blocks this merge. One new Low edge case exists (finding 1) and is not reachable through current code. Findings 2 to 4 pre-date this
branch, but findings 2 and 3 must be closed before CAL-030 turns the webhook on in production.

## Verified independently
- `npx tsc -p services/notification-service --noEmit`: exit 0 (vacuous for Prisma calls until CAL-043). `npm test -w
  @callora/notification-service`: 11 files, 448 tests pass. `npm run test:all`: 10/10 pass. No `.skip`, `.only` or `.fails` remain in this service.
- Diff scope: the two production files, tests, the plan and the backlog. No schema, migration, shared, dependency or §7 file.
- Signature check, raw-body ordering and the `email:<svix-id>` idempotency key are unchanged (`resendWebhook.ts:31-71`).
- **Real Postgres.** I ran the committed route, helpers, `emitTenantEvent` and `isSuppressed` on Postgres 17 with Prisma 5.22 and the shared
  soft-delete client, in a scratch cluster I created and removed. The migrations were applied with only the pgvector parts stubbed
  (the extension is not installed). The secret source, metering and BullMQ queue were stubs. All 19 scenario checks passed.

## Tenant isolation
- The org comes only from `organizationId` on rows matched by message id (`resendAttribution.ts:97-117`). `data.to` supplies an address only,
  never an org (`:100`). Forged `organizationId` and `tags` in a campaign bounce changed nothing on Postgres.
- With no message id, the guard at `:69` returns before any query, so an `undefined` filter can't match every row.
- Conflicting (ColdSend org-b, EmailLog org-a) and overflow (21+ logs): one global suppression, no `EmailLog` change, no `WebhookDelivery`.
  Overflow is conflicting even when all rows seen agree (`:106`).
- `ColdSend` and `EmailSend` outcomes still apply when conflicting, but only to the row that owns the message id and its own parents.
- Early webhook (id not saved yet): Unmatched, so a global suppression and no tenant event.
- A campaign open created exactly one `WebhookDelivery`, for the sending org, while another org had a log for the same address.
- **Remaining read-out:** a global BOUNCED row is shown unmasked to every tenant (finding 2). It is the only cross-org route I found.

## Suppression as a legal control
- **Every bounce or complaint with an address still attempts a suppression**, scoped to the org only for kind `org`. The one case that
  suppressed on `main` and does not now is finding 1.
- **Complaints stay global** in all cases (`resendWebhook.ts:109-117`, literal `null`).
- **Send paths.** I checked every row of the plan's table, and its line numbers are right. All six match the sending org's rows and global rows:
  `coldSendWorker.ts:101`, `coldSendAdhoc.ts:156`, `coldEmailSequences.ts:333` and `:428`, `emailCampaignWorker.ts:64`,
  `emailMarketing.ts:624` and `:797`, `email.ts:96`. The org used for the check is the one stored on the send row
  (`coldSequenceTickWorker.ts:98`, `outreachOrchestratorWorker.ts:203`).
- For outreach mail, a bounce stops only the *shadow* `ColdRecipient`, not the `OutreachRecipient`. The org suppression row is therefore the
  only thing that stops later outreach emails. It is honoured at `coldSendAdhoc.ts:156`.
- **Address normalisation: no mismatch.** The suppressed address is the matched row's value, lower-cased twice (`resendAttribution.ts:111-116`,
  `suppression.ts:17`). `isSuppressed` lower-cases the same stored value. Whitespace can't separate them: cold enrolment trims
  (`coldEmailSequences.ts:310,319,402`), campaign lists trim (`emailMarketing.ts:52-54`) and outreach enrolment validates with
  `z.string().email()` and lower-cases. A mixed-case row was suppressed and then found on Postgres.
- Known limits, unchanged here: campaign batches are not re-checked between dispatch and send. Automation mail has no live producer today: the
  only `enqueueAutomationRun` caller (`emailCampaignWorker.ts:281`) passes no email address, so the plan's automation-bounce case is latent.
- Tenants can't remove the new rows (`calling-service/src/routes/compliance.ts:224-230`, MANUAL only).

## Failure, retry and concurrency (on Postgres)
- `EmailLog` lookup fails: 500, no suppression, `bouncedAt` null, `processedAt` null.
- Same svix-id, failure inside the CAL-039 transaction: 500, cold outcomes rolled back, org suppression kept.
- Same svix-id again: 200, `totalBounced` 1, one penalty, one suppression. The next delivery is reported idempotent.
- **Exactly-once holds with the earlier ColdSend read.** Eight concurrent deliveries with one svix-id, then eight with different ids: all 200,
  `totalBounced` 1, one penalty of 2, one row. The stale row only decides whether to try. The guard decides, and the SQL is
  `UPDATE "ColdSend" ... WHERE ("bouncedAt" IS NULL AND "id" = $3)`. This closes the residual risk left open in the CAL-039 review.

## Prisma behaviour the fake can't show
- `findMany` emits three columns, `ORDER BY "createdAt" ASC LIMIT 21`. With 25 rows it returned 21, with only the selected fields.
- `updateMany` emits `UPDATE "EmailLog" ... WHERE "id" IN (...)`. With 20 matches, 20 rows changed and another org's row did not.
- **CAL-035 is wrong as filed. qa is right.** Prisma 5.22 drops an OR branch whose only value is `undefined`. With only an org-a row present,
  `OR: [{ organizationId: undefined }, { organizationId: null }]` counted 0, and `isSuppressed(email, null)` returned not suppressed, so it
  matches global rows only. (A plain top-level `organizationId: undefined` does match every row: it counted 1.) There is no over-suppression.
  Close CAL-035 or reduce it to a readability change (`orgId ? [org, null] : [null]`).

## Logging
- The conflicting-case log (`resendWebhook.ts:83-89`) holds the svix-id, type and counts only: no address, message id or secret.
- The handler error log (`:197`) prints the raw error. It **can** contain row values: a forced Postgres constraint error printed
  `Failing row contains (...)` with the full row. It holds no secret. The line is unchanged here (finding 5, F-6).

## Findings
**1. Low (new): a bounce for a ColdSend whose organization row is gone suppresses nobody.** `resendWebhook.ts:101-106` with
`suppression.ts:20`. `ColdSend.organizationId` has no foreign key, but `EmailSuppression.organizationId` does. Scenario: an operator
hard-deletes an org, its `ColdSend` rows survive, and a late bounce arrives. The upsert fails on
`EmailSuppression_organizationId_fkey`, so every Svix retry returns 500 and nothing is written. I reproduced this. On `main`, with no
`EmailLog`, that bounce became a global row. No code path deletes an organization, and GDPR erasure keeps the row
(`crm-service/src/routes/privacy.ts`), so it needs manual SQL. Complaints are unaffected. Fix: in the bounce path, fall back to a
global row on P2003. It can ride with CAL-033.

**2. Medium (pre-existing exposure, slightly widened; blocks CAL-030, not this merge): global BOUNCED addresses are shown unmasked to every
tenant.** `services/calling-service/src/routes/compliance.ts:193-209`: the query includes `organizationId: null`, and `:204` masks
only COMPLAINED. Scenario: tenant A's campaign bounce arrives before its `EmailSend` row is saved, or A's test send bounces. The row is
global, and tenant B reads A's prospect address in `GET /suppressions`. SMTP mail is always Unmatched, so if SMTP runs through the same
Resend account (the catalog suggests `smtp.resend.com`, `secretCatalog.ts:41`), users' own addresses from password-reset and welcome mail
are listed too. The branch widens this only where `main`'s address fallback would have picked an org. Fix: do not list platform rows to
tenants, or mask **every** row with a null org whatever its reason. Masking still shows the domain, so omission is better.

**3. Medium (pre-existing, compliance; close before any production outbound, so add it to the CAL-030 gate): mail sent with no
suppression check.**
- **Call follow-up.** `calling-service/src/services/callTools.ts:478` to `notification-service/src/routes/send.ts:132` to plain `sendEmail`.
  A prospect who unsubscribed or complained can still be emailed. Two facts limit it today: the template names the tool suggests
  (`qualified_lead`, `pricing_followup`, `callTools.ts:718`) are not keys in `send.ts:16-58`, so they return 400. But `template` is a
  free string, so real keys such as `welcome` or `passwordReset` do send.
- The same call accepts a model-chosen `recipientEmail` (`:470`) and passes through `args.data` (`:484`). A caller who steers the assistant
  could have a Callora-branded password-reset email with a chosen `resetUrl` sent to a third party. `organizationId` is nested in `data`, so
  `send.ts:86` never sees it and the send is not metered (CLAUDE.md rule 4).
- **Campaign test send.** `emailMarketing.ts:389` sends real campaign content to any address a tenant types, unchecked and unmetered.
- **Fail-open.** `sendTenantEmail` sends when the check throws (`email.ts:115-117`).

  Fix: call `isSuppressed(to, orgId)` on both paths, allow-list the call-tool templates (never auth or billing ones), pass a top-level
  `organizationId`, and fail closed. Genuine transactional mail (password reset, dunning) must stay exempt.

**4. Low (pre-existing): `upsertSuppression` overwrites a stronger reason.** `suppression.ts:22,32`. On Postgres, a global COMPLAINED row
became BOUNCED after a later unmatched bounce, which also unmasks it (finding 2). An org's UNSUBSCRIBED row loses its opt-out record the
same way. Mail stays blocked. Fix: never downgrade COMPLAINED or UNSUBSCRIBED to BOUNCED.

**5. Low (pre-existing): raw error logging** at `resendWebhook.ts:197`. Log `err.name` and `err.code` only.

## Plan follow-ups F-1 to F-6
| Item | Rating | Before CAL-030? |
|---|---|---|
| F-1 index on `EmailLog.providerMessageId` | Low now, Medium at volume | **Yes.** Every event scans the table, and a lookup that times out now means no suppression. 500,000 rows: 12.6 ms (parallel scan, warm cache), 0.02 ms with the index |
| F-2 send-id tag for early webhooks | Low | No. Suppression already fails wide; only stats and the domain penalty are lost |
| F-3 mask global rows | Medium | **Yes** (finding 2) |
| F-4 unchecked prospect mail, fail-open check | Medium, compliance | **Yes**, as a go-live gate. It is independent of webhook routing (finding 3) |
| F-5 reason precedence | Low | **Yes, inside CAL-033**, which already precedes CAL-030 (finding 4) |
| F-6 raw error log | Low | Preferably; one line, can ride with CAL-033 (finding 5) |

CAL-037 may follow this item: the F9 precondition is met.

## Not verified
- A live Resend delivery, including whether SMTP mail through Resend produces these webhooks in the production account.
- BullMQ delivery to tenant endpoints (the queue was stubbed; CAL-037).
- The cold-send, outreach and campaign workers against Postgres. I read them, and the qa worker tests use mocks.
- Behaviour under production load or pool exhaustion (CAL-047).

Accepted and not counted as findings: an attributed bounce is scoped to the sending org (question pending with Kavinda), and the suppressing
event types are unchanged (CAL-033).

## Summary for the human
CAL-038 is safe to merge. Bounces, opens and clicks are now tied to a tenant only through our own record of the message, so one customer's
email can no longer change another customer's suppression list or logs, or reach its webhooks. When ownership is unclear, the address is
blocked for everyone and no tenant is notified. I confirmed this, the retry behaviour and exactly-once counting on a real Postgres database.
Complaints still block for everyone, and every campaign, cold-email and automation path respects the new per-tenant blocks. Before CAL-030
goes live, three things need fixing: customers can see each other's bounced addresses in the suppression list (F-3), call follow-up emails and
campaign test sends skip the suppression check (F-4), and the `EmailLog` lookup needs an index (F-1). CAL-033 should also stop a later bounce from
overwriting a complaint or unsubscribe record. CAL-035 describes a bug that does not exist and can be closed.
