# CAL-039 — Make the cold-send webhook branch retry-safe

needs-approval: no · type: bug · owner: backend-dev · services: notification

## Spec

**Problem.** In `routes/resendWebhook.ts` the cold-send branch (`:123-209`) writes its outcomes one after another with no
transaction: `coldSend.update` (sets `bouncedAt`, `complainedAt`, `deliveredAt` and so on, `:163`), then `coldSequence.update`
(counter, `:168`), then `coldRecipient.update` (stop, `:174`), then the `coldEmailDomain.update` reputation penalty and
auto-cooldown (`:189`). Whether an event still has work to do is decided by a guard on the first write (`!coldSend.bouncedAt`
and the like, `:134-160`). If a later write throws, the handler returns 500 and Svix retries, but on the retry the guard is already
false, so nothing is applied and the event is marked processed. A hard-bounced recipient is never stopped, the counter is lost and
the domain never takes its penalty or cooldown (CAL-027 security review finding 3, Medium; origin F10).

This item makes every outcome of one event commit together, or not at all, and makes the retry apply whatever the failed attempt
did not. It must keep counting a duplicate delivery once.

**Acceptance criteria**
1. For a cold-send `email.bounced` with a matching `ColdSend`, all four outcomes happen exactly once: `coldSend.bouncedAt` set,
   `ColdSequence.totalBounced` incremented by 1, `ColdRecipient` set to BOUNCED with `nextSendAt` null, and the domain
   reputation reduced by 2 (with COOLDOWN status and `cooldownUntil` when the score drops below 50).
2. For `email.complained` the same four outcomes happen exactly once (`complainedAt`, `totalComplained`, recipient UNSUBSCRIBED,
   reputation reduced by 10 with the same cooldown rule).
3. Failed then retried: if any one of the four writes fails on the first delivery (test each in turn: `coldSend`, `coldSequence`,
   `coldRecipient`, `coldEmailDomain`), the response is 500 and the event is not marked processed. A second delivery with the same
   `svix-id` returns 200 and the end state is exactly the same as a first delivery that never failed. No counter is incremented
   twice and no penalty is applied twice, and the recipient is stopped.
4. After a failed first attempt, none of the four outcomes persist from that attempt. Test: with the `coldEmailDomain` write
   failing, `coldSend.bouncedAt`, the counter and the recipient status are all unchanged before the retry.
5. Duplicates are still counted once. A redelivery with the same `svix-id` after success returns 200 `idempotent: true` and writes
   nothing. A different `svix-id` for the same bounce or complaint (a second `email.bounced` for an already-bounced send) does not
   increment the counter or apply the penalty again.
6. Two deliveries processed concurrently for the same `ColdSend` and event type apply the outcomes once. Either they are
   serialised, or the guard is checked inside the same atomic write as the update. The architect picks the mechanism. qa checks
   the contract with a test that makes the guard fail inside the write (the row has `bouncedAt` set by the other delivery) and
   expects no counter increment.
7. The other cold-send events (`delivered`, `opened`, `clicked`, `unsubscribed`) get the same all-or-nothing handling for their
   `coldSend` and `ColdSequence` writes (and recipient stop for unsubscribe). Their existing which-event-counts rules do not change.
8. The pinned `it.fails("a retry after a partial failure still stops the recipient")` in `src/__tests__/resendWebhook.test.ts`
   (~468) becomes a passing `it`.
9. Existing resendWebhook tests (Svix verification, idempotency, global suppression, legacy EmailSend branch) still pass.
   The legacy `EmailSend` branch and the EmailLog and suppression writes above the cold branch are not changed.
10. No schema change and no new dependency.

**Out of scope**
- Which events suppress or count (CAL-033 / D-005, including permanent vs transient bounces and `email.delivery_delayed`).
- Which org a suppression or EmailLog update is attributed to (CAL-038). This item does not change the `upsertSuppression`,
  `emailLog.update` or `emitTenantEvent` calls.
- Making the legacy campaign (`EmailSend` / `EmailCampaign`) branch retry-safe. File it separately if wanted.
- Making the suppression write atomic with the cold-send outcomes (it is idempotent already, and CAL-038 and CAL-033 change it).
- Production routing of the webhook (CAL-030).

**Compliance / security notes**
- This is a suppression-reliability fix. Today a failed retry can leave a hard-bounced or complaining recipient still ACTIVE, so
  the worker keeps mailing them. The fix only strengthens stopping. Nothing is weakened.
- Tenant isolation: the rows touched are those reached from our own `ColdSend` (found by `providerMessageId`). No org id is read
  from the payload. This does not change.
- Idempotency (rule 6) must stay: `svix-id` key, `email:` prefix, `processedAt` set only after all writes succeed.
- No cost-incurring action is added.
- Blocks CAL-030 together with CAL-032 and CAL-038.

## Technical plan

### Approach
Move the cold-send handling out of the route (`resendWebhook.ts:127-203`) into a new `services/notification-service/src/lib/coldSendEvents.ts`
with two functions. `planColdSendEvent` is pure: it maps (`ColdSend` row, event type) to a plan or `null`, using today's rules unchanged.
`applyColdSendPlan` runs the plan in **one interactive `prisma.$transaction(async (tx) => …)`**. Its first statement is a guarded
`tx.coldSend.updateMany({ where: { id, <guard> }, data })`. The remaining writes run only when that returns `count === 1`. On `count === 0`,
another delivery already applied the outcome, so the function returns without writing.
The route keeps the `coldSend.findUnique` lookup, calls the two functions, then sets `processedAt` and returns `kind: "cold"` as today
(`:204-208`). The diff in `resendWebhook.ts` is about 80 lines removed and 5 added. CAL-033 will edit only the planner and CAL-038 only
the lookup and suppression lines, so their conflicts with this item stay small. Existing interactive transactions to copy:
`shared/src/quota/index.ts:249` and `services/auth-service/src/routes/auth.ts:102`. Prisma is 5.22 and interactive transactions are GA.

**Decisions**
- **Interactive transaction, not an array transaction.** An array `$transaction([...])` builds every statement before any of them runs,
  so later writes can't depend on the guard's `count`. If a concurrent delivery won the guard, the array would still increment the counter
  and apply the penalty again, which breaks AC 5 and 6. A raw-SQL CTE could do it in one statement, but it is harder to review and goes
  against the `$queryRaw`-only convention. Rejected.
- **The guard lives in the write's `WHERE`, not in a prior read.** Postgres runs at READ COMMITTED (the default, and Prisma doesn't change it,
  so no `isolationLevel` option is set). Under READ COMMITTED, a second `UPDATE … WHERE id = $1 AND "bouncedAt" IS NULL` blocks on the first
  transaction's row lock. Once the first commits, Postgres re-checks the `WHERE` against the new row version and updates 0 rows. That is
  the serialisation point AC 6 asks for. SERIALIZABLE is not needed and would add 40001 retries. Guards per event, using today's rules:

  | event | guard added to `where` | `data` (unchanged from today) | sequence counter | recipient stop | domain penalty |
  |---|---|---|---|---|---|
  | `email.delivered` | `deliveredAt: null` | `deliveredAt, status: DELIVERED` | `totalDelivered` | – | – |
  | `email.opened` | `openedAt: null` | `openedAt, status: OPENED, openCount: { increment: 1 }` | `totalOpened` | – | – |
  | `email.clicked` | `clickedAt: null` | `clickedAt, status: CLICKED, clickCount: { increment: 1 }` | `totalClicked` | – | – |
  | `email.bounced` | `bouncedAt: null` | `bouncedAt, status: BOUNCED` | `totalBounced` | BOUNCED | 2 |
  | `email.complained` | `complainedAt: null` | `complainedAt, status: COMPLAINED` | `totalComplained` | UNSUBSCRIBED | 10 |
  | `email.unsubscribed` / `contact.unsubscribed` | `status: { not: "BOUNCED" }` | `status: BOUNCED` | `totalUnsubscribed` | UNSUBSCRIBED | – |

  The `openCount`/`clickCount` increments stay inside the guarded update, so the webhook adds at most 1 per send, as it does today.
  The tracking pixel and click routes (`coldEmailTracking.ts:46,82`) also increment them, without a guard. That is out of scope (see follow-up F-B).
- **Keep the in-memory pre-check as a fast path.** The planner still returns `null` when the row read in the route already shows the outcome
  (`!coldSend.bouncedAt` and so on). Repeat opens and redeliveries then skip opening a transaction. Correctness depends only on the
  guard inside the transaction. The pre-check is an optimisation and must not be the only check.
- **Domain reputation without a lost update.** Today the code reads the score, computes `max(0, score - penalty)` in JS and writes back
  (`:181-200`). Two concurrent penalties on the same domain can lose one. The domain is a hot row shared by every send on it, often the
  platform pool across orgs. Replace it with:
  1. `const { domainId } = await tx.coldEmailSender.findUnique({ where: { id: senderId }, select: { domainId: true } })`. Skip if the sender
     is missing, as today. Drop the `include: { domain: true }`: the score is no longer read here.
  2. `const after = await tx.coldEmailDomain.update({ where: { id: domainId }, data: { reputationScore: { decrement: penalty } } })`.
     This runs as an atomic `SET "reputationScore" = "reputationScore" - $1` and takes the row lock.
  3. Only if `after.reputationScore < 50`: `tx.coldEmailDomain.update({ where: { id: domainId }, data: { reputationScore: Math.max(0, after.reputationScore), status: "COOLDOWN", cooldownUntil: now + 24h } })`.
     Computing from `after` is safe because this transaction holds the row lock from step 2 until commit, so nothing can change
     the score between the two statements. `max(0, x) < 50` is the same test as `x < 50`, so behaviour matches today exactly, including
     re-setting `cooldownUntil` on each further penalty and overwriting any status with COOLDOWN (see follow-up F-A).
  Prisma can't express `GREATEST(0, …)` in an update. The alternative, follow-up `updateMany` calls with `reputationScore: { lt: 0 }` and
  `{ lt: 50 }` filters, is also correct but has one more statement and needs more fake support. Not chosen.
- **Write order inside the transaction: `coldSend` → `coldRecipient` → `coldSequence` → `coldEmailSender` (read) → `coldEmailDomain`.**
  `coldEmailInbound.ts:201-224` locks `coldRecipient` before `coldSequence` in its own transaction. Using the same order avoids a lock-order
  deadlock between a bounce and a reply for the same recipient. The domain, the hottest row, goes last so its lock is held for the
  shortest time. `senderPool.ts:179` locks sender → domain, and this transaction only reads the sender, so there is no cycle.
  The other cold writers (`coldSendWorker.ts`, `coldWarmupWorker.ts`, `coldEmailTracking.ts`) run single-statement autocommits.
- **Every write in the callback goes through `tx`, never `prisma`.** A `prisma.*` call inside the callback commits outside the transaction
  and silently brings back the bug. qa adds a test that catches this (below).
- **`processedAt` stays outside the transaction**, in the route as today. If the transaction commits and the `processedAt` write then
  fails, the retry's guard matches 0 rows, nothing is applied twice, and `processedAt` is set. Moving it inside would add nothing and
  would widen the diff.
- **Transaction options:** Prisma's defaults (`maxWait` 2 s, `timeout` 5 s). A timeout throws, the route returns 500 and Svix retries,
  which is now safe.

**Contract** (qa can write planner tests against this while backend-dev builds):
```ts
// services/notification-service/src/lib/coldSendEvents.ts
export interface ColdSendRow {
  id: string; sequenceId: string; recipientId: string; senderId: string | null; status: string;
  deliveredAt: Date | null; openedAt: Date | null; clickedAt: Date | null; bouncedAt: Date | null; complainedAt: Date | null;
}
export type ColdSequenceCounter =
  | "totalDelivered" | "totalOpened" | "totalClicked" | "totalBounced" | "totalComplained" | "totalUnsubscribed";
export interface ColdSendPlan {
  guard: Record<string, unknown>;          // merged into where: { id, ...guard }
  data: Record<string, unknown>;           // ColdSend update (timestamps from `now`)
  counter: ColdSequenceCounter;
  stopRecipient: "BOUNCED" | "UNSUBSCRIBED" | null;
  penalty: number | null;                  // 2 bounce, 10 complaint
}
export function planColdSendEvent(coldSend: ColdSendRow, type: string, now: Date): ColdSendPlan | null;
/** Returns true if this call applied the outcome, false if the guard matched nothing. Throws on any DB error (whole tx rolled back). */
export async function applyColdSendPlan(coldSend: ColdSendRow, plan: ColdSendPlan, now: Date): Promise<boolean>;
```
Use Prisma's generated input types for `guard`/`data` if they can be reached without `any`. The repo idiom for the tx type is
`Parameters<Parameters<typeof prisma.$transaction>[0]>[0]`, but defining the callback inline means it isn't needed. The existing
`as never` on the computed counter key (`:170`) may stay, with a one-line comment.

### Changes by owner

**backend-dev — notification-service** (may touch only these files. Must not edit tests.)
- [ ] `services/notification-service/src/lib/coldSendEvents.ts` (new): the contract and decisions above.
- [ ] `services/notification-service/src/routes/resendWebhook.ts`: replace `:128-203` with the plan/apply calls. Keep the
  `coldSend.findUnique` (`:124`), the `processedAt` update and the `kind: "cold"` response (`:204-208`). No other lines change:
  the suppression, EmailLog, legacy `EmailSend` branch and `emitTenantEvent` stay untouched (AC 9, out of scope).
- [ ] No changes to `shared/**`, `package.json`, schema or bundles. `npx tsc -p services/notification-service --noEmit` clean.

**qa** (fake changes can start in parallel; route tests after backend-dev). May touch `services/notification-service/src/__tests__/**`.
- [ ] `src/__tests__/helpers/fakePrisma.ts`. It needs these, and must stay backward compatible because `coldEmailInbound.test.ts`,
  `coldReplyCost.test.ts` and `resendMount.test.ts` also use it:
  1. **Interactive `$transaction`.** Today `$transaction` only iterates an array (`:171-182`). A callback argument throws `TypeError`
     (not iterable), which would look like a failure. When the argument is a function: take the same table snapshot, `await fn(tx)`, and
     restore the snapshot on throw. `updateMany` count semantics already work: `{ count }`, with `null` matching only NULL or absent fields.
  2. **A `tx` object distinct from `client`.** Give it its own `vi.fn` delegates backed by the same tables and `execute()`, and expose it
     as `fakeDb.tx`. Tests can then assert that cold writes went through the transaction. Today the callback could receive `client` itself,
     and a stray `prisma.*` inside the callback would still be rolled back by the snapshot, so the bug would be invisible.
  3. **`failOnce` works on both.** Move failure injection into `execute()` (a pending-failure queue keyed by `model.method`), so
     `failOnce("coldSequence", "update")` fires whether the call comes through `client` or `tx`.
  4. **Serialise transactions** with a promise-chain mutex. This models Postgres row locks, and it stops one transaction's snapshot rollback
     from wiping a concurrent transaction's writes. It is needed for the concurrent test.
  5. **Operators.** `{ not: value }` in `matches()` (unsubscribe guard), and `{ decrement: n }` in `apply()`. `select`/`include` can stay
     ignored: the new code reads `sender.domainId`, which the fake returns.
- [ ] `src/__tests__/resendWebhook.test.ts`: the cases below. Flip `it.fails` at `:468` to `it`. Seed `coldEmailSender { id, domainId }`
  and `coldEmailDomain { id, reputationScore, status: "ACTIVE" }` for the penalty cases. The current `cold-send events` seed has
  `senderId: null`, so no domain test exists today.
- [ ] Optional: `src/__tests__/coldSendEvents.test.ts`, pure planner tests (the table above, one row per event plus the null cases).

**security-reviewer**: `docs/reviews/CAL-039-security.md` (focus on stop-reliability and lock order).

### Schema
None (AC 10). `ColdSend.bouncedAt`/`complainedAt`/`deliveredAt`/`openedAt`/`clickedAt` and `status` already exist. `reputationScore` is a
`Float`, so `decrement` is fine. No new index: every guarded write is by primary key.

### Cross-cutting checks
- **Webhook signatures + idempotency (rule 6):** unchanged. `svix-id` key with the `email:` prefix, and `processedAt` set only after the
  transaction commits. The guard is a second idempotency layer per (ColdSend, outcome), and it covers distinct svix-ids too (AC 5).
- **Tenant scoping (rule 1):** every row touched is reached by id from our own `ColdSend` (found by `providerMessageId`). No org or id is
  read from the payload. A domain can be platform-pool (`organizationId: null`), so one tenant's bounces penalise a shared domain.
  That is today's behaviour, by design.
- **DNC / consent / suppression (rule 5, CASL):** this strengthens the recipient stop, which now always lands with the bounce. Nothing is weakened.
- **`getSecret()`:** unchanged (`RESEND_WEBHOOK_SECRET` via `getServiceSecret`).
- **Quota + spend cap:** n/a. No cost-incurring action.
- **Audit log:** n/a. Not a platform mutation.
- **shared/:** untouched.

### Tests required (qa)
All in `resendWebhook.test.ts` (`cold-send events`), seeded with ColdSend `cs-1` (sender `snd-1` → domain `dom-1`, score 100), sequence
`seq-1`, recipient `rcpt-1` ACTIVE with a `nextSendAt`. "Clean end state" means: `bouncedAt` set, `status` BOUNCED, `totalBounced` 1,
recipient `{ status: BOUNCED, nextSendAt: null }`, domain score 98, status ACTIVE, `processedAt` set.
1. **AC 1:** bounce → 200 `kind: "cold"`, clean end state.
2. **AC 2:** complaint → `complainedAt`, `totalComplained` 1, recipient UNSUBSCRIBED, score 90.
3. **Cooldown boundary:** score 52 + bounce → 50, still ACTIVE, no `cooldownUntil`. Score 51 + bounce → 49, COOLDOWN, `cooldownUntil`
   within ±1 min of now+24h. Score 5 + complaint → 0 (clamped), COOLDOWN.
4. **AC 3 + 4, one case per write** (`it.each`). Inject a failure on `coldSend.updateMany`, `coldRecipient.update`, `coldSequence.update`
   or `coldEmailDomain.update`. First delivery → 500 and `processedAt` unset. **Before the retry**, assert that none of the four outcomes
   persisted: `bouncedAt` null, `totalBounced` 0, recipient ACTIVE with its `nextSendAt`, score 100. Retry with the same svix-id → 200 and the
   clean end state. Also: `coldEmailSender.findUnique` failing, and the second (cooldown) domain update failing with a seed of score 51.
5. **Flipped `:468`:** `it("a retry after a partial failure still stops the recipient")` passes unchanged except for `.fails` (it injects
   on `coldSequence.update`).
6. **`processedAt` write fails after commit:** `failOnce("resendWebhookEvent", "update")` → 500. The retry → 200, `totalBounced` still 1, score 98.
7. **AC 5, redelivery:** after success, same svix-id → 200 `idempotent: true` and `fakeDb.writes()` adds nothing.
8. **AC 5, second distinct event:** a second `email.bounced` with a new svix-id → 200, `totalBounced` 1, score 98, recipient unchanged.
   Same for a second complaint.
9. **AC 6, guard inside the write (the contract test).** Seed `cs-1` already bounced (`bouncedAt` set, `totalBounced: 1`, score 98, recipient
   BOUNCED). Mock `coldSend.findUnique` once to return a stale copy with `bouncedAt: null, status: "SENT"` (the other delivery committed
   between our read and our write). Expect 200, `totalBounced` 1, score 98, `coldRecipient.update` and `coldEmailDomain.update` not called,
   and `processedAt` set.
10. **AC 6, concurrent:** `Promise.all` of two bounces with different svix-ids → both 200, `totalBounced` 1, score 98, exactly one
    `coldSend.updateMany` returned `count: 1`.
11. **Writes go through `tx`:** after a bounce, `fakeDb.client.coldSend.updateMany`, `client.coldSequence.update`,
    `client.coldRecipient.update` and `client.coldEmailDomain.update` were **not** called, and the `fakeDb.tx` equivalents were.
12. **AC 7:** `delivered`, `opened` and `clicked` each sent twice with distinct svix-ids → their counter is 1, and for opened/clicked
    `openCount`/`clickCount` is 1. With `coldSequence.update` failing once, the `coldSend` timestamp is not persisted, and the retry
    applies both. Unsubscribe → recipient UNSUBSCRIBED, `totalUnsubscribed` 1, and a second unsubscribe is a no-op. Unsubscribe on a send
    with status BOUNCED is a no-op (existing rule).
13. **Cross-tenant negative:** seed a second org's ColdSend (`cs-a`, different `providerMessageId`, own sequence, recipient and domain). Bounce
    `cs-1` with a payload that also carries `organizationId`, `sequenceId` and `recipientId` of org-a in `data`. org-a's sequence,
    recipient and domain are unchanged.
14. **AC 9:** the whole existing file stays green, including the legacy `EmailSend` branch and the F9 `it.fails` pair (`:423`, `:429`),
    which must stay `.fails`.

### Risks & rollback
- **Lock contention on hot rows.** The `ColdSequence` and `ColdEmailDomain` locks are now held for the transaction (about 5 round trips)
  rather than one statement. A burst of events for one sequence or one shared domain serialises, and each transaction holds a pool connection
  while it waits. This is acceptable at current volume. If a transaction hits the 5 s timeout, the route returns 500 and Svix retries, which is safe.
- **Deadlock with other transactions.** This is mitigated by the write order above. A Postgres deadlock (40P01) would abort one side with an
  error, and both webhooks are retry-safe, so the impact is a delayed retry, not data loss.
- **The fake is not Postgres.** Tests prove the guard contract, not real isolation. There is still no DB-backed test in the repo
  (CLAUDE.md §9). Residual risk is low because the guarantee rests on documented READ COMMITTED UPDATE re-check behaviour.
- **A stray `prisma.*` in the callback.** Caught by test 11.
- **Rollback:** revert the PR. There is no schema or data change. Reverting brings back the original bug, nothing worse.

### Order
1. In parallel: backend-dev (`coldSendEvents.ts` + route), and qa on the `fakePrisma.ts` extensions plus the optional planner tests against the contract.
2. qa writes the route tests (1–14) after backend-dev.
3. security-reviewer → PR (human merges). Land before CAL-033 and CAL-038, which will then rebase onto `coldSendEvents.ts`.

### Proposed follow-ups (for the product-owner; not in this item)
- **F-A (backend-dev, Medium): reputation penalty overrides a manual suspension.** `resendWebhook.ts:193-197` sets COOLDOWN whatever the
  current status is. `coldWarmupWorker.ts:120-131` then auto-restores COOLDOWN → WARMING, so a domain an admin SUSPENDED gets un-suspended
  by its own bounces. Fix: do not change status when it is SUSPENDED. This plan keeps today's behaviour, per AC 7.
- **F-B (backend-dev, Low): open and click counts are double-sourced.** The webhook and `coldEmailTracking.ts:42-60,80-104` both set
  `openedAt`/`clickedAt` and increment `totalOpened`/`totalClicked` with a read-then-write check, so a concurrent pixel hit and
  `email.opened` can count the first open twice. The tracking routes also read the guard non-atomically. They could reuse
  `applyColdSendPlan`'s guard pattern.
- **F-C (backend-dev, Low): out-of-order events overwrite status.** A `delivered`/`opened` arriving after `bounced` sets `status` back
  to DELIVERED/OPENED (each guard only checks its own timestamp), and a bounce overwrites a REPLIED/COMPLETED recipient. This plan
  keeps the behaviour. Could be decided alongside CAL-033.

## Log
- 2026-11-28 product-owner: spec written
- 2026-11-28 architect: technical plan written
- 2026-11-28 backend-dev: added lib/coldSendEvents.ts (plan + guarded interactive tx, atomic domain decrement) and wired resendWebhook.ts cold branch to it (1b2d21b)
- 2026-11-28 qa: extended fakePrisma (interactive tx, tx handle, mutex, failOnce in execute, not/decrement); 46 new cold-send route tests + planner tests, flipped it.fails; 9 mutations checked (1c1ae16)
- 2026-11-28 backend-dev: security N2 — updateMany where puts id last; count>1 throws (rolls back); 2 tests in coldSendEvents.test.ts
- 2026-11-28 security-reviewer: PASS WITH NOTES (docs/reviews/CAL-039-security.md). No blocking findings; verified tsc, 231 notification tests, test:all 10/10. F-A confirmed and widened (VERIFYING too, Medium), F-B confirmed (+openCount double-source), F-C confirmed; new F-D (warmup worker stale reputation write-back). Notes: N1 shared Prisma types resolve to any (repo-wide), N2 guard spread order / throw on count>1 before CAL-033, N3 pool/timeout under hot-row contention.
- 2026-11-28 orchestrator: N2 applied by backend-dev (1314acb). Real-Postgres check (throwaway DB, Prisma 5.22, compiled coldSendEvents.js): 15 concurrent identical bounces applied once; 20 concurrent bounces on one domain lost no decrement (100→58); 7 concurrent complaints → COOLDOWN, clamped to 0; 10 concurrent opens counted once. With the guard removed the same harness failed (15 applications, score 70), so it detects the bug.
