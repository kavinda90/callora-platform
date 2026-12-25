# CAL-033 — Suppress only permanent bounces and complaints, and never weaken a suppression

needs-approval: yes (policy is D-005; Kavinda asked for this item to be started 2026-12-25) · type: compliance · owner: backend-dev · services: notification

## Spec

**Problem.** The Resend webhook does not follow D-005, and its suppression writes can lose information.
- `services/notification-service/src/routes/resendWebhook.ts:99-108`: every `email.bounced`, whatever its type, and every
  `email.delivery_delayed` adds a BOUNCED suppression and sets `EmailLog` to BOUNCED. A routine deferral loses a good address for good,
  because tenants can only remove MANUAL rows (`services/calling-service/src/routes/compliance.ts:224-230`).
- Every `email.bounced` also stops the cold recipient, counts a bounce and costs the sender domain 2 points
  (`lib/coldSendEvents.ts:83-91`), and stamps a legacy campaign send as bounced (`resendWebhook.ts:154-156`).
- `lib/suppression.ts:22,32` overwrites the stored reason, so a later bounce turns COMPLAINED or UNSUBSCRIBED into BOUNCED.
- An org-scoped write for a deleted organisation fails on the `organizationId` foreign key (P2003, `schema.prisma:606`), and every Svix
  retry fails the same way. Nobody is suppressed (CAL-038 review, finding 1).

**User story.** As a tenant, a temporary delivery problem does not cost me a contact. As a recipient, once I complain or opt out, that
record holds and stops further mail.

**Bounce classes** (from `data.bounce.type` on `email.bounced`)

| Class | Value | Effect |
|---|---|---|
| Permanent | `Permanent`, compared ignoring case | as a bounce today |
| Temporary | `Transient`, `Temporary`, `Undetermined`, ignoring case | nothing |
| Unrecognised | missing, not a string, or any other value | nothing, plus one warning |

Casing carries no meaning, so `permanent` is a hard bounce. A missing or unknown value is not treated as permanent: D-005 names one value
that suppresses, a bounce is not an opt-out (D-007), and a wrong suppression can't be undone by the tenant. The cost of being wrong the
other way is more mail to a dead address. The warning is there so that a change in Resend's payload shape does not silently switch bounce
suppression off.

**Effects by event**

| | Permanent bounce | Temporary or unrecognised bounce, and `delivery_delayed` |
|---|---|---|
| Suppression | BOUNCED, scope per D-007 | none |
| `EmailLog` status | BOUNCED | unchanged |
| `ColdSend` row, sequence bounce counter | as today | unchanged |
| Cold recipient | stopped | not stopped |
| Domain reputation | 2 points | no penalty |
| Legacy `EmailSend` and campaign counter | as today | unchanged |

"Scope per D-007" means the sending org when CAL-038 attributes the
event to one org, and global in the platform, unmatched and conflicting cases. Complaints stay global.

**Reason precedence**, for each row (org rows and global rows alike):
`COMPLAINED` > `UNSUBSCRIBED` > `BOUNCED` > `MANUAL`.
A write replaces `reason` and `source` when the new reason is equal or higher, and otherwise changes nothing. A stored reason outside this
list is never overwritten. `MANUAL` is lowest because the tenant can delete it, so an automatic event must be able to lock the row.
`reason` is a free string in the schema (`schema.prisma:602`), not an enum.

**Acceptance criteria**

Checked by tests in `services/notification-service/src/__tests__/` unless said otherwise.

1. `email.bounced` with type `Permanent`, `permanent` or `PERMANENT` writes the suppression, sets `EmailLog` to BOUNCED and applies the
   cold-send and legacy campaign outcomes as today.
2. `email.bounced` with type `Transient`, `Temporary` or `Undetermined` (any casing), and `email.delivery_delayed`, write no suppression, no
   `EmailLog`, `ColdSend`, `ColdRecipient`, `ColdSequence`, `ColdEmailDomain`, `EmailSend` or `EmailCampaign` change, and emit no tenant
   event. The response is 200 and the event is marked processed.
3. `email.bounced` with no `data.bounce`, no `type`, a non-string type or an unknown string behaves as criterion 2 and logs exactly one
   warning. The warning holds the event id and says whether the type was missing or unrecognised. It holds no email address, no payload and
   no raw value unless that value is 1 to 32 letters. Criteria 1 and 2 log no such warning.
4. A temporary bounce followed by a permanent bounce for the same message (different `svix-id`), for a `ColdSend` and for an `EmailSend`:
   the second stamps the row, counts once, stops the cold recipient and applies one domain penalty. The reverse order gives the same totals.
5. `email.unsubscribed` and `contact.unsubscribed` behave exactly as today (no suppression write; see Out of scope).
6. A stored UNSUBSCRIBED row, as `routes/emailCompliance.ts` writes it, survives a later permanent bounce for the same org unchanged.
7. Precedence, for an org row and for a global row, over every pair of the four reasons: the stored `reason` and `source` are the higher
   one, or the newer one when equal. A stored reason outside the list is unchanged.
8. The precedence condition is part of the update itself, so a complaint committed between a bounce's read and its write is not overwritten.
9. An org-scoped suppression write that fails with P2003 writes a global row with the same reason and source, under the same precedence,
   logs one warning without the address, and the event completes with 200. A later redelivery adds no second row.
10. Any other error on a suppression write, and a P2003 from any other write, still returns 500, writes no global row in its place and
    leaves the event unprocessed.
11. No suppression write receives `organizationId: undefined`.
12. CAL-038 attribution and CAL-039 transaction behaviour are otherwise unchanged. Existing tests that expect the old policy are updated:
    bounce fixtures carry `data.bounce.type: "Permanent"`, and the three tests that expect a delay to suppress
    (`resendWebhook.test.ts:311`, `:950`, `:1034`) no longer do. Assertions on `emailSuppression.upsert` follow the new write path.
13. No schema change and no new dependency. `npx tsc -p services/notification-service --noEmit` and
    `npm test -w @callora/notification-service` pass.

**Behaviour changes to expect**
- A temporarily bounced message stays at its earlier status (usually SENT) and is not in bounce counts. The cold sequence goes on to its
  next step, and an address that only ever soft-bounces is never suppressed.
- A dead organisation's late bounce blocks the address for everyone. This needs a hard-deleted org, which no code does today.

**Out of scope**
- Writing a suppression for `email.unsubscribed` / `contact.unsubscribed`. Resend's published event list has neither (checked 2026-12-25,
  https://resend.com/docs/webhooks/event-types), so it would be code for events that never arrive. Our one-click link is the opt-out path.
- `email.suppressed`, which Resend sends when its own suppression list blocks a send. We ignore it today. Proposed follow-up.
- Domain COOLDOWN overwriting other statuses (CAL-042).
- Event ordering and status precedence on send rows (CAL-044), beyond criterion 4.
- `routes/emailCompliance.ts`, including its null-org upsert (CAL-034). It and `workers/coldReplyWorker.ts:82-98` write UNSUBSCRIBED
  directly, not through `upsertSuppression`. Both write org rows, which no code marks COMPLAINED today, so they can't downgrade one now.
  CAL-034 gets the precedence by switching to the helper.
- Production routing of the webhook (CAL-030), raw error logging at `resendWebhook.ts:197` (CAL-048), masking global rows (CAL-055).
- Other Resend event types, and any change to org attribution.
- Repairing rows already written. The product is not live.

**Compliance / security notes**
- CLAUDE.md rule 5: complaints and opt-outs keep their record and keep blocking. Nothing here removes a suppression row.
- Resend documents three bounce types, `Permanent`, `Transient` and `Undetermined`
  (https://resend.com/docs/dashboard/emails/email-bounces), and its payload example also names `Temporary`. This matches D-005. CAL-030 go-live should confirm them against a real payload by sending to a
  known-bad address and checking that a suppression appears and the criterion 3 warning does not.
- Rule 6 (signature, idempotency, raw body) is unchanged.

**Open question for Kavinda**
- D-005 does not cover a bounce whose type is missing or unrecognised. **Default in this spec: do not suppress, log a warning.** If you
  prefer to suppress, only criterion 3 and the class table change.

## Technical plan

### Approach
Classify once, early. After the idempotency upsert and before the ownership lookups, the route asks a small pure helper
(`lib/bounceType.ts`, new) for the bounce class. `delivery_delayed` and every bounce that is not permanent are marked processed and
answered with 200 there. So suppression, `EmailLog`, the cold plan and the legacy `EmailSend` branch only ever see permanent bounces, and
`bouncedAt` stays unset for a later one. `lib/coldSendEvents.ts` and `lib/resendAttribution.ts` don't change, which leaves CAL-042 and
CAL-044 a clean file. `upsertSuppression` becomes find, then guarded `updateMany` or `create`, with the precedence in the update's WHERE,
as `applyColdSendPlan` does (CAL-039).

### Decisions
- **Early return.** It is one decision point, and it also saves the three lookups, including the unindexed `EmailLog` scan (CAL-056).
  Two small effects: a temporary bounce of a cold send answers `{ received: true }` without `kind: "cold"`, and logs no "conflicting
  ownership" error, because nothing is attributed. Rejected: a class argument for `planColdSendEvent`, and rewriting `type`, which would
  leave four places to keep in step.
- **One write path for org and global rows.** `{ email, organizationId: null }` is a valid filter (`IS NULL`) in `findFirst` and
  `updateMany`; only the compound-unique `where` rejects null. `prisma.emailSuppression.upsert` is no longer used here: its `update` has
  no condition.
- **Precedence is atomic.** `reason: { in: <reasons equal or lower> }` sits in the UPDATE's WHERE. Under READ COMMITTED a second writer
  waits on the row lock, then Postgres re-checks the WHERE against the committed row, so it matches nothing if a complaint got there first.
  An unrecognised stored reason is never in the list. This relies on Prisma 5.22 putting a scalar-only `updateMany` filter in the UPDATE,
  the same residual risk recorded in `docs/reviews/CAL-039-security.md:57`; the fake can't show it.
- **Races**

  | Race | Result |
  |---|---|
  | Org row, create against create | `@@unique([email, organizationId])` stops the second: P2002, then the guarded update runs. The other row is committed by then, so the higher reason wins in either order |
  | Global row, create against create | No P2002. The index (`20260501100000_init/migration.sql:891`) is a plain one, so Postgres treats nulls as distinct and both rows are stored |
  | Global row exists, two writers | Serialised by the row lock; the higher reason wins |
  | Row deleted between find and update | The update matches 0 rows and the suppression is lost. Needs a tenant to delete a MANUAL row in that instant. No code writes MANUAL rows today, and nothing deletes global rows, so complaints are safe. Accepted |

- **Duplicate global rows: the chance of creating them is unchanged, their effect is smaller.** The gap between find and create is the
  same as today. Mail is blocked either way, since every check accepts any matching row. Today a later write updates one arbitrary
  duplicate. `updateMany` applies the rule to each, so a later complaint marks them all, and a bounce can't touch the COMPLAINED one.
  Preventing them needs a partial unique index (follow-up F-1). The P2002 branch already covers global rows once it exists.
- **P2003: check `code` only, around this one write.**
  - `EmailSuppression` has exactly one foreign key, and only `create` sets it (`reason` and `source` can't raise it). The `try` contains
    nothing but `EmailSuppression` statements, so a P2003 from any other write can't reach it. That is a stronger guarantee than reading `meta`.
  - Expected `meta` on Postgres is `{ modelName: "EmailSuppression", field_name: "EmailSuppression_organizationId_fkey (index)" }`. Don't
    branch on it: the engine takes the name from the Postgres error text, and a different wording would bring back the endless 500. Leave a
    comment saying the check must be narrowed if the model gets a second foreign key.
  - Read the code by narrowing `unknown`: `typeof err === "object" && err !== null && "code" in err && err.code === "P2003"`. Don't use
    `instanceof`. `@callora/shared` doesn't export `Prisma`, and the class in the service's own `@prisma/client` is not the one the shared
    generated client throws (it bundles its own runtime), so `instanceof` would always be false. Tests mock `@callora/shared`, so a plain
    `Error` with a `code` works there. The repo already checks codes this way (`routes/coldEmailDomains.ts:245`).
  - The fallback runs the same write with `organizationId: null`. A null org can't raise P2003, and P2003 is only caught when the org was
    not null, so it can't loop.
- **`undefined` org.** `prisma` is `any` here (CAL-043), and `updateMany` with `organizationId: undefined` would match **every** org's row.
  Normalise with `?? null` on entry: an unknown org means a global row, the same rule as D-007.
- **Not inside `$transaction`.** A P2002 or P2003 aborts the surrounding Postgres transaction, so the recovery would fail. Say so in the
  function comment, for CAL-034.

**Callers.** Only `resendWebhook.ts` calls `upsertSuppression`, twice:

| Caller | Args | After this change |
|---|---|---|
| Bounce (`:101`) | owner org or null, BOUNCED | Permanent only. Keeps UNSUBSCRIBED and COMPLAINED, locks MANUAL, falls back to global for a dead org |
| Complaint (`:111`) | null, COMPLAINED | Highest reason, so it always applies, except over an unrecognised stored reason. That row still blocks mail |

`routes/emailCompliance.ts:41` and `workers/coldReplyWorker.ts:82` write directly and are not touched. If one of them creates the org row
first, our `create` gets P2002 and the guarded update leaves UNSUBSCRIBED alone.

**Contract** (qa can write tests against this while backend-dev builds):
```ts
// services/notification-service/src/lib/bounceType.ts — pure, no imports
export type BounceClass =
  | { kind: "permanent" }
  | { kind: "temporary" }
  | { kind: "unrecognised"; problem: "missing" | "unknown"; value?: string }; // value only if /^[A-Za-z]{1,32}$/
/** `data` is the event's data object. */
export function classifyBounce(data: Record<string, unknown>): BounceClass;

// services/notification-service/src/lib/suppression.ts
export type SuppressionReason = "COMPLAINED" | "UNSUBSCRIBED" | "BOUNCED" | "MANUAL";
export async function upsertSuppression(args: {
  email: string; organizationId: string | null; reason: SuppressionReason; source: string;
}): Promise<void>;
```
`missing`: `bounce` is not an object, or `type` is absent or null. `unknown`: anything else outside the table, including `""` and non-strings.

### Changes by owner

**backend-dev, notification-service** (only these three files; no tests). The worktree has no `node_modules`: run `npm ci`,
`npm run prisma:generate -w @callora/shared` and `npm run build -w @callora/shared` first, and do not commit regenerated Prisma files.
- [ ] `services/notification-service/src/lib/bounceType.ts` (new): the contract above.
- [ ] `services/notification-service/src/lib/suppression.ts`:
  1. An inner `writeSuppression({ email, organizationId, reason, source })`:
     - `findFirst({ where: { email, organizationId } })`. If found, run the guarded update and return.
     - Otherwise `create`. On P2002 run the guarded update; rethrow anything else.
     - Guarded update: `updateMany({ where: { email, organizationId, reason: { in: replaceable } }, data: { reason, source } })`. A count of
       0 is a normal result.
  2. `upsertSuppression` lower-cases the address, normalises the org and calls it. On P2003 with a non-null org: one `console.warn` with the
     org id, reason and source (no address, no error object), then `writeSuppression` with a null org. Rethrow anything else.
  3. Replace the header comment: precedence order, why the condition is in the WHERE, the null handling, the P2003 scope, no transactions.
- [ ] `services/notification-service/src/routes/resendWebhook.ts`:
  1. After `const data` (`:73`), and only for `email.bounced`, call `classifyBounce(data)`. If unrecognised, one `console.warn` with
     `eventId`, `problem` and `value` when present.
  2. For `email.delivery_delayed`, or a bounce that is not permanent: set `processedAt` and return `200 { received: true }`, before `:79`.
  3. `:99`: the condition becomes `type === "email.bounced"`. Everything after it stays as is.
- [ ] `npx tsc -p services/notification-service --noEmit`. It also compiles the tests, so expect one error at
  `resendWebhook.test.ts:350-351` (`reason` is a plain `string`) until qa fixes it. Don't widen the type to avoid it.

**qa** (may touch only `services/notification-service/src/__tests__/**`)
- [ ] `helpers/fakePrisma.ts`:
  - Enforce the `emailSuppression` unique key in `insert()`: a second row with the same email and the same **non-null** org throws an error
    with `code: "P2002"`. Two null-org rows must be allowed, as in Postgres.
  - `failOnce` accepts an `Error` as well as a message, so a test can queue `Object.assign(new Error("…"), { code: "P2003" })`.
  - `updateMany` with `in`, and null filters, already work.
- [ ] `resendWebhook.test.ts`, existing tests:
  - `payload()` (`:35`): default `bounce: { type: "Permanent" }` for `email.bounced`. Covers every bounce fixture; `data` can override it.
  - Delay: `:311` expects no suppression; drop `email.delivery_delayed` from `:950` and `:1034` (covered by new test 2).
  - `upsert` is no longer called. `:192` becomes `create` called once; `:214` fails `create`; `:289` expects the guarded `updateMany`;
    `:384-387` checks `create` data; `:959` and `:1149` check `create` and `updateMany` arguments. Left as they are, `:959` and `:1149`
    pass without testing anything. Replace `expectNoNullCompoundUpsert` (`:245-250`) with "`upsert` is never called".
  - `afterEach` at `:931`: add `updateMany` `where` to the scopes checked for an undefined org.
  - `:349`: `reason: "BOUNCED" as const`.
- [ ] `bounceType.test.ts` and `suppression.test.ts` (new), and new route tests: see below.

`coldSendEvents.test.ts`, `resendAttribution.test.ts` and `coldEmailSecrets.test.ts` need no change.

**security-reviewer**: `docs/reviews/CAL-033-security.md`. Focus on the precedence and the P2003 scope. On a scratch Postgres, confirm that
`updateMany` issues one UPDATE with the `reason` filter in it, and that a dead org gives code P2003 (the fake proves neither).

### Schema
None.

### Cross-cutting checks
- **Suppression (rule 5, CASL):** the point of the item. No row is removed, no complaint or opt-out is downgraded, and a dead org's bounce
  still blocks. Send-side checks are unchanged.
- **Tenant scoping (rule 1):** every write filters on the attributed org or an explicit null. The fallback is global by design.
- **Webhook signature and idempotency (rule 6):** unchanged; the early return sits after both and sets `processedAt`.
- **`getSecret()`, quota and spend cap, audit log, call-side DNC/consent:** not applicable. **`shared/`:** untouched.

### Tests required (qa)
Numbers in brackets are the acceptance criteria.
1. [1] Permanent in three casings, for an `EmailLog`, a `ColdSend` and an `EmailSend`: all outcomes as today.
2. [2] Temporary, Transient and Undetermined (mixed casing) and `delivery_delayed`, with all tables seeded: `fakeDb.writes()` holds only
   `resendWebhookEvent` writes, no emit, no warning, 200, `processedAt` set. Same for a conflicting owner.
3. [3] No `bounce`, `bounce` a string, no `type`, `null`, `""`, a number, an object, `"Weird"`, a 33-letter value and one containing an
   address: as test 2, with one warning holding the event id and the problem. Only `Weird` is echoed, and no `@` is logged.
4. [4] Temporary then permanent, and the reverse, with different `svix-id`s, for a `ColdSend` and an `EmailSend`: same totals, one penalty.
5. [5] The existing unsubscribe tests pass unchanged; add that neither type calls `emailSuppression`.
6. [6] A stored org row UNSUBSCRIBED / ONE_CLICK survives a permanent bounce for that org.
7. [7] All 16 pairs, for an org row and a global row, with a different `source`. Then a stored `LEGACY`, and lower-case `complained`:
   unchanged by every reason.
8. [8] Barrier on `findFirst`: it returns a BOUNCED or MANUAL row, then a complaint is committed, then the bounce's update runs. COMPLAINED
   stays. Also assert the `updateMany` WHERE shape.
9. [7, 8] Create against create, using the two-party barrier from `:689`. Org row, BOUNCED against COMPLAINED, in both orders: one row,
   COMPLAINED, no error. Global row: two rows are possible, one of them is COMPLAINED, and a later complaint marks both.
10. [9] P2003 on an org `create`: one global row with the same reason and source, one warning without the address, 200, `processedAt` set.
    Again with a second `svix-id`: still one row. With a global COMPLAINED or UNSUBSCRIBED row already there: unchanged.
11. [10] 500, `processedAt` unset and no global row for: an error without a code, or P2024, on `create`; any error on `findFirst` or
    `updateMany`; P2003 on `emailLog.updateMany`, `coldSequence.update` and `emailSend.update`. In those last three the org suppression is
    already written; assert that no **global** row is. P2003 on a complaint's global `create` is not retried.
12. [11] **Cross-tenant negative:** org-a and org-b both hold a row for the address, and a bounce for org-b leaves org-a's and the global row
    alone. `upsertSuppression` called with an undefined org (cast) writes a global row and touches no org row.
13. [12, 13] The whole suite and tsc pass.

### Risks & rollback
- **Resend renames or drops the type.** Bounce suppression then stops, with one warning per event. The CAL-030 gate must check a real payload.
- **Soft-bouncing addresses keep getting mail.** Follows from D-005. Resend and the receiving server still see those attempts.
- **The fake is not Postgres.** It can't prove the lock and re-check behaviour or the real error codes. Covered by the reviewer's check.
- **Rollback:** revert the PR. No schema or data change; rows already written stay valid. CAL-030 must not ship without this item.

### Order
1. In parallel: backend-dev (all three files); qa on the fake and the two helper test files.
2. qa route tests, after backend-dev.
3. security-reviewer, then PR (human merges). CAL-034, CAL-042 and CAL-044 come after the merge.

### Proposed follow-ups (for the product-owner; not in this item)
- **F-1 (db-migration, Low):** partial unique index on `EmailSuppression(email) WHERE "organizationId" IS NULL`, after merging any duplicates.
  Prisma can't express it in the schema file, so it needs a hand-written migration.
- **F-2 (backend-dev, calling-service, Low):** the suppression delete (`services/calling-service/src/routes/compliance.ts:220-231`) checks for
  MANUAL, then deletes by id, so a bounce arriving in between is deleted. Put the reason and the org in the delete's WHERE.

## Log
- 2026-12-25 product-owner: spec
- 2026-12-25 main session: checked Resend docs; removed the unsubscribe-event suppression (events do not exist), confirmed bounce types
- 2026-12-25 architect: technical plan
- 2026-12-25 backend-dev: bounce classification, reason precedence and P2003 fallback in notification-service (fdaa936)
- 2026-12-25 qa: updated old-policy tests and added bounce, precedence, race and P2003 coverage; 686 notification tests pass, 41 mutations all killed, no production bug found (b3b507e)
- 2026-12-25 security-reviewer: PASS WITH NOTES (docs/reviews/CAL-033-security.md); findings to be filed as backlog items. CAL-055, which the review lists as blocking CAL-030, has since merged (PR #16)
