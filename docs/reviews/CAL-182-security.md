# CAL-182 security review: nightly scoring is shared fairly, a weekly digest goes out once

Branch `cal-182-fair-scoring`, commit bcc31da against `cal-144-billing-edges`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. The branch adds no security weakness.

*Run* means campaign-service's tests, or tests in a temporary copy with single lines changed. *Read* means by reading only. No vendor and no database were used.

## Findings

### 1. Low, new: one search through all calls per customer
`services/campaign-service/src/workers/scorecardWorker.ts:39-50`. `CallLog` has no index on `leadId` or on `createdAt` alone, so the query for each customer probably reads the whole table, also for customers without calls. Before, one query did it for all. Campaign calls wait on the same queue meanwhile. *Read*; not measured.
*Fix:* load only organisations that have such a call since yesterday. Later, an index on `leadId` and `createdAt` (migration).

### 2. Low, new: a refused customer keeps its share
`scorecardWorker.ts:75`. Shares are fixed before the budget check. With 600 calls each and one customer at its limit, only 250 were scored (*run*). Criterion 1 says that what one doesn't need goes to the others.
*Fix:* say so in the plan, or work out the shares again after a refusal.

### 3. Low, new: a digest that wasn't sent can stay claimed
`services/campaign-service/src/workers/coachingDigestWorker.ts:119-132`. If the email is refused and giving the claim back fails too, the digest counts as maybe sent (*run*). It can still be opened. Criterion 3 promises the claim back.
*Fix, optional:* remember outside the `try` that the email was refused.

### 4. Low, new: two changes that no test holds
Without `orderBy` (`scorecardWorker.ts:50`) and without `status: "READY"` in the claim (`coachingDigestWorker.ts:83`), the tests still pass (*run*).
*Fix:* a test for each.

## Answers
- **Tenant isolation.** Both new queries are limited to the organisation, whose id comes from the database. Deleted calls stay hidden (*read*). Without the limit on calls, 13 tests fail (*run*).
- **Deleted or blocked organisations.** Left out of the list, and checked again before every scoring request and before each digest is made (*run*).
- **The 500 and the budget.** `fairShares` always ended, gave nobody more than wanted and never passed the total in 200,000 random cases (*run*). One reservation per customer covers exactly its share (*read*).
- **Sent twice?** No. Only the run that claimed a digest sends it or gives the claim back. A failed update after sending keeps the claim (*run*). A new digest made by the customer keeps `emailedAt` (*read*).
- **Other readers of `emailedAt`.** Only the list and detail answers of the coaching API return it. No page uses it (*read*).
- **The plan.** Its other claims about the code hold (*read*). What it says about Google's models wasn't checked.

## Checks
All 526 campaign-service tests pass and it typechecks (*run*). No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
The change is safe to merge. A busy customer no longer uses up the night's scoring, and two digest jobs at once send one email. The notes are small. The one to do before there are many customers is the first, because the nightly job gets slower with each customer.

## After the review (main session)
- Finding 1: only customers with calls are read. An index on `CallLog` waits for a schema change.
- Finding 2 and more than 500 customers: written in the plan.
- Finding 3: an email that was refused is never taken for one that may have been sent.
- Finding 4: tests for both. A digest isn't emailed when its customer is blocked or deleted meanwhile.
- The reviewer hasn't rechecked these fixes.
