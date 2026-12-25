# CAL-142 — security review

Branch `cal-142-unsuspend` (6b2154c) vs `origin/main` (4cc09d4). Reviewer: security-reviewer · 2026-12-25
No plan file. Source: finding 2 of `CAL-071-security.md`, on branch `cal-071-overdue-can-pay` (920586c).

**Verdict:** PASS WITH NOTES

The free access that CAL-071 reported is closed, except when a Stripe event is saved at the same moment (finding 1, Medium). That needs an overlap of a few milliseconds, and the change is a clear improvement without it, so it doesn't block. The fix is one line plus tests, and I recommend making it before the merge, because the code comment promises the opposite.
No off-limits file is changed, and there is no migration or new dependency.

## Verified by running
All in a copy outside the worktree, with fake keys and a stand-in for Stripe.

| Check | Result |
|---|---|
| Tests of platform-service; type checks of platform-service and frontend | 44 of 44 pass, 27 of them new; both clean |
| Unsuspend and PATCH against Stripe events on my own Postgres 17, in every order of their steps | Events lost: finding 1. No deadlock |
| Every subscription status with the status before the suspension, and all 6 organisation statuses with all subscriptions | As described under question 2 |
| Tenant token, `alg: none`, expired token, unknown operator | 401 on both routes |
| `confirm` as `"true"`, `1` or `null`; `PAUSED_NO_CREDIT`; an object as status | 400 on both routes |
| 22 changes that break the code | 14 caught, 8 not: finding 3 |
| Merge with `cal-071-overdue-can-pay` | No conflict (`git merge-tree`) |

The tables came from the schema, not the migrations. The race runs used the real routes, `subscriptionSync.ts` and the event handler in `billing.ts`.

## Answers to the questions
**1. Lock order.** A deadlock between the two can't happen: unsuspend locks only the organisation and merely reads the subscription. An event can be lost: finding 1.

**2. Combinations** (*run*).

| Subscription | Unsuspend without a status gives | PATCH to `ACTIVE` or `TRIAL` |
|---|---|---|
| `ACTIVE` | `ACTIVE` | 200 |
| `PAST_DUE` | `PAST_DUE` | 409 without `confirm` |
| `CANCELED` | `CANCELED` | 409 without `confirm` |
| `TRIALING`, `INCOMPLETE` or none | the status before the suspension, otherwise `TRIAL` | 200 |

- **TRIAL is the right answer when nothing is known.** It gives the same access as `ACTIVE`, and the trial job can still end it. That the job skips `TRIALING` is CAL-076.
- **Pay-as-you-go.** Sign-up always creates a `TRIALING` subscription, so these customers come back as `TRIAL`. One with an old cancelled subscription is locked out: finding 2.
- **`PAUSED_NO_CREDIT`.** Nothing in the code sets it today (*read*). A customer suspended from it would come back as `TRIAL`, and PATCH can move one out of it.
- **`PAST_DUE`.** The 14 days start again when the suspension is lifted, so the customer isn't closed at once (*read*).

**3. Access, input, audit.** Only a platform login gets in, as before. Every successful change writes a row with the operator, the subscription's status and whether they confirmed; PATCH now also records the old status. Refused attempts write none. See older finding 5 for the role.

**4. Other places.** Older findings 4 and 6. The trial job (`trialExpiryWorker.ts:97` and `:117`) is in CAL-076 and CAL-125.

**5. Tests.** Finding 3.

## Findings from this change
**1. Medium (money): a Stripe event saved at the same moment is lost.** `services/platform-service/src/lib/orgStatus.ts:44-55`.
The comment says a Stripe event then waits. With CAL-071 it doesn't. Its write has the condition "not `SUSPENDED`", Postgres still sees the old `SUSPENDED` row, and so it skips the row without waiting. Unsuspend can't see the event's unsaved subscription either.

*Run*, 56 orders per case. In the other 16, one side finishes before the other starts.

| Event | CAL-071's billing code | `main`'s billing code |
|---|---|---|
| Cancellation | wrong in 40: `ACTIVE` with a `CANCELED` subscription | 0 wrong |
| Failed payment (`invoice.payment_failed`) | wrong in 40: `ACTIVE` with `PAST_DUE` | 0 wrong |
| Renewal | unsuspend wrong in 40: `PAST_DUE` although paid. PATCH to `ACTIVE`: 0 wrong | 0 wrong |
| Subscription becomes overdue (`subscription.updated`) | not run on the unfixed code, but the same condition | wrong in 40 |

PATCH to `ACTIVE` without `confirm` loses the first two in the same way. Without forced orders, starting both at once 400 times lost up to 399 events, and in some cases none.
In practice both must happen within the same few milliseconds, so it is rare. But after a cancellation Stripe sends nothing more, so nothing corrects it. A customer who paid can use "check again" from CAL-071.

Fix: lock the subscription first, in the order the Stripe events use. As the first statement of the transaction:

    await tx.$queryRaw`SELECT 1 FROM "Subscription" WHERE "organizationId" = ${id} FOR UPDATE`;

*Run* with this line: 0 wrong and no deadlock in 84 orders for each of the four events and both routes, and in 200 simultaneous starts each. Don't lock with an empty update: that moves `updatedAt`, from which the revenue page counts cancellations (`routes/mrr.ts`). Correct the comment, and add these cases to a check on a real Postgres, because the fake database can't show them.

**2. Low: the "Unsuspend" button can close a customer without saying so.** `services/platform-service/src/routes/risk.ts:74-79`, `frontend/src/app/admin/actions/index.ts:52-60`.
*Run:* an operator opened the app with `confirm` for a customer with an old cancelled subscription, such as a pay-as-you-go one. After an automatic suspension, "Unsuspend" answers 200 and sets `CANCELED`. The page then shows "resolved" in green (*read*). The operator thinks the customer is back, but they are locked out. The tenant page can still open them.
Fix: show the resulting status after the click, with a link to the tenant page if it isn't open.

**3. Low: eight of my 22 changes passed all tests.**

| Change that no test noticed | Matters? |
|---|---|
| Condition on the status removed from the locking write | Yes: a suspension saved meanwhile is overwritten |
| "Nothing was written" ignored after the locking write | Yes, for the same reason and for deletion |
| Deletion mark checked only before, or only inside, the write (2 changes) | A little: each covers for the other, except in a race. Removing both is caught |
| Oldest suspension used instead of the newest | A little |
| Status before the suspension read from another customer's audit row | Yes: tenant isolation |
| `confirm` accepts any type, on each route (2 changes) | A little |

The 14 caught include both login checks, both `confirm` conditions, `TRIAL` counting as open, and reading the subscription before the lock. That last test passes although finding 1 exists: it saves the cancellation at once, where Postgres keeps it hidden until it is committed.
Fix: one test each for the first two rows, the audit lookup and the type of `confirm`.

## Older findings, with suggested backlog entries
**4. Low (read): the anomaly check suspends without looking again.** `services/platform-service/src/risk/anomalyWorker.ts:149`. It reads all organisations first and later writes `SUSPENDED` by id alone. A customer who was cancelled or marked for deletion in between is overwritten, and the audit row records an old status.
Entry: "Suspend only if the status is still `ACTIVE` or `TRIAL` and there is no deletion mark, in the write itself, and audit only if a row changed. bug, backend-dev."

**5. Low: any platform user can change a customer's status.** `routes/risk.ts:12`, `routes/organizations.ts:13`. *Run* with `isSuperAdmin: false`: both routes work, also with `confirm`. Plans, secrets and impersonation ask for a super admin. Also, `lib/audit.ts:26` only logs a failed audit write, so the status can change without a row (*read*), against CLAUDE.md rule 7.
Entry: "Decide whether giving access despite an unpaid subscription needs a super admin, and write the audit row in the same transaction as the status. security, product-owner → backend-dev."

**6. Low (read): dunning can lift a suspension.** `services/billing-service/src/workers/dunningWorker.ts:126` sets `ACTIVE` after a successful retry, whatever the status is. It never runs today, because nothing creates its rows.
Add to CAL-111: "before starting dunning, a paid invoice must not lift an operator's or the anomaly check's suspension".

## Not checked
- The confirmation dialog in a browser. I read it and ran the type check.
- Real Stripe behaviour and event timing.

I edited no code in the worktree. The code changes were made in a copy, now deleted. `git status` shows the same generated Prisma files as before, plus this review.

## Summary for the human
Lifting a suspension now follows the subscription, and an operator must confirm before opening the app for someone whose subscription is overdue or cancelled. That closes the reported gap. One rare case remains: if Stripe reports a cancellation in the same few milliseconds, it is lost and the customer keeps free access. One extra line fixes it, and I tested that on a real database. I recommend adding it before the merge. The "Unsuspend" button should also show when the customer stays closed.

## After the review (main session)
- **Finding 1: fixed** as proposed. The subscription is locked first, in the order billing uses. The reviewer ran this statement on a real Postgres; the test here checks that it runs first and that what was saved before it counts.
- **Finding 2: fixed.** The anomalies page says "not suspended, payment overdue" or "not suspended, subscription cancelled" instead of "resolved".
- **Finding 3:** tests added for the deletion mark, a status saved after the read, the newest suspension, the organisation filter and the type of `confirm`.
- **Findings 4 and 5:** CAL-152 and CAL-153. **Finding 6:** noted on CAL-111.
