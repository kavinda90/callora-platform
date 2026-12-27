# CAL-144 security review: who is overdue, and what an overdue customer sees

Branch `cal-144-billing-edges`, commit f13b507 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. The branch adds no weakness.

*Run* means the service's tests, or tests in a temporary copy with single lines changed. *Read* means by reading only. No vendor and no database were used.

## Findings

### 1. Low, new: two changes that no test holds
- `frontend/src/app/(dashboard)/layout.tsx:72,79`: the rule for the stored status has no test in the repository.
- `services/billing-service/src/routes/billing.ts:788`: without `ofStored` in the branch for settled invoices, the invoice tests still pass (*run*). The effect would be small: that branch only stores what Stripe has.

*Fix:* a test for each.

### 2. Low, new: criterion 2 of the plan promises a little too much
`docs/plans/CAL-144-billing-edges.md:5`: the blocked screen also needs an answer from the deletion check (`layout.tsx:72`). In production, settings and that check run in the same process, so when all of it is down the dashboard of errors still appears (*read*). The API refuses anyway.
*Fix:* say so in the criterion.

## Answers
- **The customer's own invoice without `subscription`.** No case found. The invoice is fetched again with the pinned API version 2024-06-20, which has the field, so the version of the webhook doesn't matter (*read*; not checked with Stripe). A second way remains: a subscription event with `past_due` or `unpaid` makes the organisation overdue without any invoice (*read*).
- **Upgrades, checkout, top-ups.** An upgrade's invoice belongs to the subscription. A first invoice counts as before when no subscription is stored yet. Top-ups are payments without an invoice (*read*). All 830 tests pass (*run*).
- **Overdue without a reason, or out without paying.** Neither is new. Both the settled branch and "check again" store the status that Stripe has (*read*).
- **Blocked screen.** Old and new layout were compared in 252 combinations of answers. Only four differ: settings give no answer, the deletion check says "open" or "blocked", and the stored status is overdue or suspended (*run*). A half-deleted organisation gets "unfinished" or "closed" there, and a healthy one isn't stored as overdue (*read*).
- **Changed test data.** Still proves what it did. The control fails with the old data, and without the check for a closed organisation the test for a marked one fails (*run*).
- **The plan's other claims** hold: our code creates no invoice without a subscription, and the portal setting is in `docs/ops/DEPLOY_PROD.md` (*read*).

## Checks
billing-service and the frontend typecheck, and ESLint is clean for the layout (*run*). No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
An invoice written by hand at Stripe no longer locks a customer out; a failed subscription payment still does. If such an invoice isn't paid, somebody has to follow it up by hand. The two notes are small: two missing tests and one sentence in the plan.

## After the review (main session)
- Tests for both untested changes; the stored-status rule is now a small function of its own.
- The plan's criterion 2 names the deletion check.
- The dashboard's billing request has a time limit.
- The reviewer hasn't rechecked these fixes.
