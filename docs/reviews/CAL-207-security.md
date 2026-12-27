# CAL-207 security review: daily report of customers whose plan isn't the one they pay for

Branch `cal-207-plan-report`, commit 27f2983 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. Findings 1 and 2 are gaps in what is reported; best fixed before relying on the report.

*Run* means the real job on the tests' stand-in database with a stand-in for Stripe. *Read* means by reading only. Lines are in `services/billing-service/src/workers/planReportWorker.ts`.

## Findings

### 1. Medium, new: a deleted customer who is still charged isn't reported
Line 50 compares only the subscription and the plan. An organisation marked as deleted whose subscription is still live at Stripe gave no difference (*run*). Deletion cancels the subscriptions, so this needs a failure there, but then this job is the check that could notice.
*Fix:* select `organization.gdprDeletedAt` and report a live subscription of such an organisation as its own kind, with a test.

### 2. Medium, new: a customer who pays but is stored as not running isn't reported
Line 50 doesn't look at the stored status. An active subscription at Stripe with the row on `INCOMPLETE` gave no difference (*run*); `CANCELED` takes the same path (*read*). Only the opposite case is covered, from line 114 on.
*Fix:* in `compare`, report a stored `CANCELED` or `INCOMPLETE` for a live subscription, with a test.

### 3. Low, new: with the key of another Stripe account every customer is reported
Line 122 takes "Stripe doesn't have it" as a difference. With an empty list, all three paying customers got an audit row (*run*).
*Fix:* fail the job if Stripe lists no live subscription while we have running ones.

### 4. Low, new: a difference that was solved and comes back isn't written again
Line 60 compares with the last row, and nothing records that a difference ended. The same one after a correct day added no row (*run*). Nor can an operator see from the row whether it still holds.
*Fix:* write a row when a difference has ended, or say so in the plan.

### 5. Low, new: a subscription without our metadata is skipped, also for a known customer
Lines 98-102 look for the subscription's ID, then the metadata. A second one made by hand in Stripe for a customer whose `stripeCustomerId` we have stored was skipped (*run*).
*Fix:* look for `stripeCustomerId` last.

### 6. Low, new: rows can repeat in two rare cases
Two overlapping runs each wrote the row (*run*); nothing locks lines 61-68. One worker process with concurrency 1 makes that rare. The same unknown prices in another order also wrote a second row (*run*).
*Fix:* sort `priceIds` at line 54. The overlap can stay.

### 7. Low, new: a plan changed within the hour isn't left out
Line 96 looks at the start of the period, which an upgrade needn't move. Such a change was reported at once (*run*). It needs an event that is late just then, and leaves one row.
*Fix:* none needed; correct the plan's sentence.

## Older than this branch
- **Low:** the filter, links and next page of the operators' audit page go to `/audit`, but the page is at `/admin/audit` (`frontend/src/app/admin/audit/page.tsx:45`, `:52`), and no route for `/audit` was found (*read*). With a working filter, `plan_mismatch` would already list the differences of all customers.
  *Fix:* use `/admin/audit` in that file.

## Answers
- **Writes.** Only `subscriptions.list` and `retrieve` at Stripe, and only `auditLog.create` here (*read*; the database part also *run*, test).
- **Which customer.** The subscription's ID first, then the metadata that our server sets at checkout (`services/stripe.ts:280-283`). Customers can't set it (*read*).
- **Who sees the row.** Operators only. The customer's log filters on `targetOrganizationId` (`auth-service/src/routes/auditLog.ts:46`), which this row leaves empty (*read*). Keep it empty.
- **What it holds.** Plan names, Stripe's status, price and subscription IDs. No personal data, key or Stripe text there, in the log or in the failed job's reason (*read*; Stripe's text also *run*, test).
- **Missing key.** The job fails with a fixed text, writes nothing, and runs again the next day (*read*).
- **Many customers.** Pages of 100, one or two database reads each, more only for differences. It starts at 05:40, after dunning and 20 minutes before usage reporting. A longer run delays those two and loses neither. BullMQ renews its lock while the job waits for the network. Each Stripe request has a time limit (*read*).
- **Schedule.** Same form as the two others; the `io` bundle loads it (*read*).
- **The tests** prove the four kinds, the second look and that nothing else is written. Findings 1 to 7 are held by no test; nor are paging and the schedule.

## Checks
The 12 new tests pass and billing-service typechecks (*run*). No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
The job is safe to run: it reads from Stripe, changes no plan and no payment, and only operators see what it writes. It misses two cases worth knowing: a deleted customer who is still charged, and one who pays but whom we count as not running. Both are small additions. The rest is about rare repeated or missing rows.

## After the review (main session)
Findings 1 to 3 and 5 are fixed, with tests. 4: the same difference is written again after 30 days, so one that comes back shows; the plan says that no row marks its end. 6: prices are sorted; overlapping runs stay as they are. 7: the plan is corrected.
Older point: the audit page's filter, links and next page now go to the page itself.
Its "Actor" filter now finds the rows of operators and customers, which are stored under two names each.
