# CAL-039 — security review

Branch `cal-039-cold-send-retry` vs `main` (commits 4a34d6e..99f0c35). Reviewer: security-reviewer · 2026-11-28
Plan: `docs/plans/CAL-039-cold-send-retry.md`. Origin: `docs/reviews/CAL-027-security.md` finding 3 (F10).

**Verdict:** PASS WITH NOTES

No finding blocks this merge. The PR does what it says: every outcome of one cold-send event now commits together or not at all, and a
duplicate is still counted once. Notes N1 to N3 are hardening or operational items. N1 is pre-existing and repo-wide.

## Verified independently
- `npx tsc -p services/notification-service --noEmit`: exit 0. **This is vacuous for Prisma calls** (N1). I checked the types a second
  way, described under "`as never` casts".
- `npm test -w @callora/notification-service`: 7 files, 231 tests pass. `npm run test:all`: 10/10 workspaces pass.
- The pinned tests that must stay pinned are still `.fails`: `resendWebhook.test.ts:423`, `:429` (F9) and `coldEmailInbound.test.ts:189` (F3).
  `:468` is now a passing `it`, as AC 8 requires. There are no `.skip` or `.only` calls.
- Diff scope: `lib/coldSendEvents.ts` (new) and `routes/resendWebhook.ts` (backend-dev commit 1b2d21b). Tests (qa commit 1c1ae16).
  `docs/backlog.md` and the plan. No schema, migration, shared, bundle, dependency or §7 off-limits file is touched.
- Signature verification, raw-body ordering, the `email:<svix-id>` idempotency key, the suppression and EmailLog writes and the legacy
  `EmailSend` branch are unchanged (`resendWebhook.ts:30-123`, `:139-196`). No secret is read, logged or returned.

## Behaviour parity of `planColdSendEvent` with `main`
I compared the planner (`coldSendEvents.ts:51-114`) line by line with the code it replaced (`main:resendWebhook.ts:129-203`). The events
that count, the pre-checks, the `ColdSend` data, the counters, the recipient stop values and the penalties (2 and 10) are identical.
That includes the odd existing rule that an unsubscribe sets `ColdSend.status = BOUNCED`. The differences are all in atomicity or not
observable:
- The cooldown test now compares before clamping: `after < 50`, then `max(0, after)` (`:160-164`). Before, it clamped and then compared.
  `max(0,x) < 50` is the same test as `x < 50`. The unclamped negative value only exists inside the transaction and is never committed.
- The penalty is now an atomic `decrement` (`:156-159`) instead of a write-back from a stale JS read. This fixes a lost update between
  concurrent penalties. It is strictly more correct.
- `cooldownUntil` is based on `now` instead of `Date.now()`, a difference of milliseconds.
- The sender read uses `select: { domainId }` instead of `include: { domain }`. `ColdEmailSender.domainId` is required, with an FK and
  `onDelete: Cascade`, so a sender always had a domain. The result is the same.
- If a ColdSend is deleted between the lookup and the write, `main` threw P2025 (500, then the retry fell through to the non-cold path).
  The new code gets `count 0` and returns 200 `kind: "cold"`. Neither path applies any cold outcome, so the end state is the same.
- The recipient write now runs before the sequence write (`:136-146`). Both run inside the transaction, so the order is not visible from
  outside.

## Exactly-once under READ COMMITTED
- The guarded `tx.coldSend.updateMany({ where: { id, <guard> } })` is the first statement (`:130-134`). Every guard column is
  non-nullable or a plain timestamp, and `status` is a non-null enum, so `status <> 'BOUNCED'` behaves exactly like the JS `!==`. A second
  delivery blocks on the row lock. After the first commits, Postgres re-checks the WHERE against the new row version, so the second matches
  0 rows and returns before any other write (`:135`). The covering tests are the stale-read contract test, the concurrent test with a
  barrier, and an assertion on the WHERE shape (`resendWebhook.test.ts`, "AC6" and "the guard is part of the write's WHERE").
- **No write escapes `tx`.** Every statement in the callback (`:130-168`) uses `tx.`. The only `prisma.*` write after it is `processedAt`
  (`resendWebhook.ts:132`). It sits outside the transaction by design: if it fails, the retry's guard matches 0 rows. Both cases are tested.
- **Deadlock.** I found no lock cycle. All of our updates change non-key columns, so each takes FOR NO KEY UPDATE. That lock does not
  conflict with the FK KEY SHARE locks taken when the worker inserts a `ColdSend`.
  - `coldEmailInbound.ts:201-226` locks recipient, then sequence. We lock coldSend, then recipient, then sequence, then domain, so the
    order is the same. `ColdReply` has no relations in the schema, so its insert takes no parent locks.
  - `senderPool.ts:179-194` locks sender, then domain. We read the sender with a plain SELECT and take no lock on it.
  - A sender delete (`coldEmailAdmin.ts:342`, `coldEmailDomains.ts:296`) cascades SET NULL into `ColdSend` and waits on our row. We
    never wait on the sender's row, so there is no cycle.
  - Every other cold writer is a single-statement autocommit. There are no hard deletes of sequences, recipients or domains.
- **Timeouts and pool.** Prisma's defaults apply: `maxWait` 2 s and `timeout` 5 s. If either is hit, Prisma throws (P2028), the whole
  transaction rolls back, the route returns 500 and Svix retries. That is safe (N3 covers pool pressure).
- **Residual risk:** this depends on Prisma 5.22 putting the filter in the `UPDATE`'s own WHERE for a filter-only `updateMany`. I could
  not observe the SQL without a database. Confirm it once with `log: ["query"]` against a dev DB, or with the DB-backed test that is already
  on the backlog (CLAUDE.md §9).

## Tenant scoping
The only value taken from the payload is `providerMessageId`, which is signed by Svix and used only to find our own `ColdSend`
(`resendWebhook.ts:125`). `sequenceId`, `recipientId` and `senderId` come from that row (`coldSendEvents.ts:131,138,144,150`), and
`domainId` comes from the sender row (`:157`). The cross-tenant test posts org-a's ids in `data` and checks that org-a's rows are
unchanged. A platform-pool domain (`organizationId: null`) is penalised by any tenant's bounces. That is existing behaviour, by design.

## `as never` casts
The casts are at `:131`, `:132` and `:145`. They hide no wrong column. Because tsc resolves `prisma` to `any` here (N1), I generated the
client from this branch's schema into a scratch directory and checked each `guard`/`data` shape against it with `satisfies`. Every one
passed: the six data objects against `ColdSendUpdateManyMutationInput`, the six guards against `ColdSendWhereInput`, all six counter keys
against `ColdSequenceUpdateInput`, and the recipient and domain writes uncast. A misspelt column failed the check as a negative control.

## Test fake (`__tests__/helpers/fakePrisma.ts`): no vacuous passes found
- `failOnce` now fires in `execute()` instead of at call time. The other user, `coldEmailInbound.test.ts:393,408`, awaits every queued
  call, so the same call fails as before, and those tests assert the 500.
- The `{ not }` operator: only `coldSendWorker.ts:281` and two `email: { not: null }` filters use it, and no test exercises them. Before,
  `{ not }` never matched. It now has correct semantics, including `not: null`.
- `writes()` now also counts writes through `tx`, which makes "writes nothing" assertions (`coldEmailInbound.test.ts:229,318,325,333,348`)
  stricter, not weaker.
- **Limitation.** The mutex serialises whole transactions. On its own, the concurrent test would also pass if the code read inside the
  transaction and then wrote, which Postgres would not serialise. The stale-read test and the WHERE-shape assertion close that gap, so
  keep both.

## Findings
None at critical, high or medium. Notes:

**N1 — Low (pre-existing, repo-wide): service typechecks don't check Prisma calls at all.** `shared/dist/prisma/index.d.ts:1` imports
`./generated/index.js`, but `shared`'s build (`tsc`) never puts the generated client into `dist/`. With `skipLibCheck`, `prisma` therefore
resolves to `any` in every service. To confirm, I wrote a scratch file importing `shared/dist`. It calls
`prisma.notAModel.findMany()` and `coldSend.updateMany({ where: { nope: 1 } })`, and it typechecks with exit 0. Failure scenario: a
misspelt or wrong-model field in a tenant query passes CI and fails only at runtime. Prisma does reject unknown fields at runtime, so it
fails loudly rather than silently. Fix: have the shared build copy or emit the generated client into `dist/prisma/generated`, or point
`paths` at the generated types. File it as a backlog item. Until then, "typecheck clean" in CLAUDE.md §9 overstates the guarantee.

**N2 — Low (hardening, matters for CAL-033): the guard spread can override the id scope.** At `coldSendEvents.ts:131`,
`{ id: coldSend.id, ...plan.guard } as never` lets a guard key `id`, `OR` or `AND` widen or replace the id filter, and the cast stops tsc
from noticing. Separately, `:135` treats `count !== 1` as "already applied" and returns false. The transaction then commits instead of
rolling back. No current guard does this. CAL-033 will edit the planner next. Fix: write `{ ...plan.guard, id: coldSend.id }`, and throw
when `claimed.count > 1` so the transaction rolls back.

**N3 — Low (operational): connection hold time.** The interactive transaction holds one pool connection for about 5 round trips. Lock
waits on the hot `ColdSequence` and `ColdEmailDomain` rows (all orgs on a platform-pool domain) now happen while that connection is
held. There is one `PrismaClient` per process (`shared/src/prisma/index.ts:63`), and the io bundle runs calling, billing and
notification in one process. No `connection_limit` is set (`docker-compose.compact.yml:77,116,151`), so the pool is Prisma's default
(2 × CPUs + 1). Failure scenario: a bounce storm on one shared domain fills the pool, and Stripe or Vapi webhooks in the same process
get P2024 or P2028. This route is retry-safe. Those other routes depend on their own idempotency. This is acceptable at current
volume. Fix later: set an explicit `connection_limit`, pass `{ maxWait, timeout }` explicitly, and alert on P2024/P2028.

## Architect follow-ups
- **F-A — confirmed, Medium, and wider than stated.** `coldSendEvents.ts:160-168` (moved from `main:resendWebhook.ts:193-197`) sets
  COOLDOWN whatever the current status is. `coldWarmupWorker.ts:120-133` then moves COOLDOWN to WARMING. An admin can set SUSPENDED
  (`coldEmailAdmin.ts:237-250`, enum at `:222-226`), and the domain's own bounces then un-suspend it. The same applies to **VERIFYING**,
  which a failed DNS re-check sets (`coldEmailAdmin.ts:186-192`). Bounces from earlier sends move such a domain to COOLDOWN and then
  WARMING, which `senderPool.ts:65` treats as sendable, so DNS re-verification is skipped. Fix: change status only when the current
  status is ACTIVE or WARMING, for example with a `tx.coldEmailDomain.updateMany` filtered on that status. Keep the score decrement
  unconditional.
- **F-B — confirmed, Low, plus one more case.** `coldEmailTracking.ts:43-60` and `:79-93` read and then write, so a concurrent pixel
  hit and `email.opened` can both count the first open. A sequential case exists too. The webhook increments `openCount` on the first
  open (`coldSendEvents.ts:68`), and the pixel increments it on every hit (`coldEmailTracking.ts:49`). One real open seen by both
  Resend's tracking and our pixel, webhook first, therefore records `openCount` 2. Separately, the stop-on-click recipient write
  (`:99-104`) is a separate autocommit and its errors are swallowed (`:107`). That is the same partial-failure class as CAL-039.
  Stop-on-click is not a legal stop, so this stays Low.
- **F-C — confirmed, Low.** The delivered, opened and clicked plans set `status` unconditionally (`coldSendEvents.ts:59,68,77`). Their
  guards (`:58,67,76`) check only their own timestamp. The recipient stop (`:136-140`) has no status guard. One consequence I can point
  at: an out-of-order `delivered` that overwrites a BOUNCED send's status re-opens the unsubscribe guard (`:103,106`), so
  `totalUnsubscribed` can be counted for a bounced send. The recipient only ever moves into BOUNCED or UNSUBSCRIBED, never back to
  ACTIVE, so no stop is weakened. Decide this alongside CAL-033. The pixel route already protects status (`coldEmailTracking.ts:51`).
- **F-D — new, Low, pre-existing.** `coldWarmupWorker.ts:139-174` and `:190-201` write `reputationScore` back from a value read at the
  start of the daily tick (`d.reputationScore - 25`, `+ 1`, `- 5`). A webhook penalty committed during the tick is overwritten. Fix: use
  `increment`/`decrement` as this PR does.

## Summary for the human
CAL-039 is safe to merge. The cold-send branch of the Resend webhook now applies the bounce or complaint stamp, the sequence counter, the
recipient stop and the domain penalty in one interactive transaction. A guarded `updateMany` in that transaction makes concurrent or
duplicate deliveries count once under READ COMMITTED. I checked it against `main` line by line. The rules for which events count, stop
or penalise are unchanged, and the only behavioural change is a fix to a lost update on the domain score. I found no lock-order cycle with
the inbound-reply or sender-pool transactions, every id comes from our own `ColdSend` row, and the `as never` casts hide no wrong column.
I verified that against a freshly generated client, because the repo's typecheck turns out not to check Prisma calls at all (N1,
pre-existing). This change only strengthens compliance: a hard-bounced or complaining recipient is now always stopped, even after a
failed attempt. Before CAL-033 edits the planner, flip the guard spread order and throw when `count > 1` (N2). File F-A as Medium: bounces
can un-suspend an admin-suspended domain, or skip DNS re-verification on a VERIFYING one.
