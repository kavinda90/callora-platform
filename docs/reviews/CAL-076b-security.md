# CAL-076 security review, part 2: ended trials pause

**Verdict: PASS WITH NOTES**

Branch `cal-076b-pause`, commit f78498e, reviewed 2026-12-28 with `git diff cal-076-trials-pause...HEAD`. Part 1 has its own review.
*Run* = tried here, in a throwaway copy outside the repo. *Read* = by reading only. "Removed" = the protection was taken out in that copy and the service's tests were run again.
No vendor, running server or real database was used.

Nobody who owes money gets a second subscription, and no paused trial opens without a payment. Someone who has paid isn't left paused.
Finding 1 is best fixed before an operator gives a former customer a trial. The tests of finding 4 are best added before the merge.

## Findings

### 1. Medium: a former customer who is given a trial can't buy a plan, and can close the account by mistake
`services/campaign-service/src/workers/trialExpiryWorker.ts:193-205`, `services/billing-service/src/services/planChange.ts:102`, `services/billing-service/src/routes/billing.ts:325`, `services/platform-service/src/lib/orgStatus.ts:69-83` (*Run* and *Read*)

Their subscription is stored as `CANCELED`, so they don't count as "never paid". The admin page now offers them a trial with a number of days, after one question. Then:

- During the trial the Billing page offers no plans.
- After it they see "Your payment is overdue", although this trial left no debt, and the payment page refuses them.
- "I've paid, check again" reads the old, cancelled subscription and sets the organisation to `CANCELED` at once (*Run* on the function that the button's route calls). Otherwise the daily job closes it after 14 days.

Only an operator can start this, and nobody is charged. The plan says to give such customers `ACTIVE` instead, but nothing tells the operator.
*Fix:* refuse `TRIAL` for a subscription that is `CANCELED` or `PAST_DUE`, with a text that says to use `ACTIVE`. Or offer them the plans, and treat the end of their trial like any other.

### 2. Low: someone who pays during a running trial isn't checked again if Stripe's event is lost
`frontend/src/app/(dashboard)/billing/page.tsx:101-104` (*Read*)

The paused screen asks Stripe by itself, but the Billing page of a running trial only says "Reload this page", which asks nothing. The daily job looks only once the trial is over. If the event never comes, a paying customer
keeps the trial's limits until then, up to 14 days. They aren't locked out, and a second purchase is refused.
*Fix:* use the same automatic check on that page.

### 3. Low: an account that is closed or being deleted at the same moment
`services/billing-service/src/services/trialPayment.ts:40-54` (*Run*)

The status is read before Stripe is asked, and not again before saving.

- **Being deleted:** the paid subscription is stored but not cancelled. The webhook looks again and cancels; this function doesn't. If the deletion has already asked billing, only Stripe's event can still end the subscription, and this function exists for lost events.
- **Closed by an operator meanwhile:** it becomes `ACTIVE` again. The check for overdue customers leaves such an account closed. A suspension does hold.

*Fix:* after saving, check `isOrgClosed` and cancel, as the webhook does. Open only from `TRIAL` or `PAST_DUE`. Add a test for each.

### 4. Low: protections without a test
(*Run*: removed, and all tests of the service still pass)

- `billing.ts:320`: `/sync` looking for a trial's payment. All 915 pass. This is what opens the account from the paused screen, and tests 21 and 22 of the plan.
- `trialPayment.ts:34` and `trialExpiryWorker.ts:215`: the Stripe customer from `TenantProvisioning`. Checkout stores a new customer only there, so this is the normal case. Without it, a customer whose event was lost would be paused.
- `shared/src/quota/trial.ts:28`: `INCOMPLETE` counts as never paid. The function has no test in billing, campaign or auth; the filter has one.
- `trialExpiryWorker.ts:119` and `:122`: reminders only for our own trials that are running. Without either, suspended trials or trials at Stripe would get the email too. This is test 19 of the plan.
- The email's price, which was wrong before.

The pause against a payment at the same moment was tested on a fake database, which has no row locks. By reading, the order of the locks is right.
*Fix:* one assertion for each, and one case with two connections in `tests/integration/`.

## Checked, no finding

- **Who reaches checkout** (*Read*, *Run*): suspended, closed and half-deleted organisations are refused before `refuseOverdue`; an overdue one gets 402 on `/plan` and `/checkout`; a member or viewer gets 403. Removing `refuseOverdue` from either route fails a test.
- **Second subscription** (*Read*): checkout asks Stripe first and opens the portal if one is running or overdue. One open payment page at a time, as before.
- **A debtor who looks like an ended trial** (*Read*): `past_due` and `unpaid` are stored as `PAST_DUE`. `INCOMPLETE` comes from a first payment that wasn't completed, or a Stripe trial without a card. An unfinished subscription can't replace a live one.
- **Every order of payment and pause** (*Read*, partly *Run*): the pause takes the subscription row first, like Stripe's events and the operator's change, and then needs an unpaid, ended trial. Payment first: not paused. Pause first: the event opens it. Two checks at once: one opening, one audit row (*Run*).
- **No certain answer means no pause** (*Run*): an error, nonsense or silence from billing leaves the trial open, and the next customer is still handled. A stored subscription that Stripe doesn't know is reported every day and never paused; the trial's $10 still holds.
- **Opening without payment** (*Read*): only a subscription that is active or on trial at Stripe opens the account. Our checkout sells no trial.
- **Closing** (*Run*): a never-paid account isn't closed, by the job or by billing's own check. Removing either fails a test.
- **Tenant isolation** (*Run*): Stripe ids come from the organisation's own rows, and a subscription that names another organisation is ignored. The new `/internal` route is behind the token in the `io` bundle (*Read*).
- **Operator's days** (*Run*): 1 to 30, whole numbers, only with `TRIAL`, saved with the audit row.
- **Emails, calls, charges** (*Read*): none added. Reminders go to one confirmed admin, now only for running trials. The text matches D-030.
- **Answers and logs** (*Read*, *Run*): no Stripe text, address or secret.
- **The screen** (*Read*): four automatic checks a minute at most for each load, and six are allowed. Another admin or a reload can use them up; the page then says to wait. No redirect, so no loop. Errors stay visible.
- **Compliance, webhooks, off-limits files** (*Read*): unchanged. No migration.

## Tests

*Run*: billing 915, campaign 594, platform 132, auth 287: all pass, and these four and notification typecheck. Notification: 2,699 of 2,700 at first; the failing file, about mail server errors, passed three times alone and isn't touched here.
Root tests: 1,745 of 1,746; the failing file, `crash-guard-process`, passed twice alone.
*Not run*: the checks against a real database, the frontend's typecheck and lint, and a browser.

## Summary

Pausing is careful: Stripe is asked first, any doubt leaves the customer in, and a payment wins in whichever order it arrives. The new way to the payment page is open only to an admin whose trial has ended. What remains is a dead end for former customers
who are given a trial, a check that is missing on the Billing page of a running trial, a rare overlap with closing or deleting an account, and a few missing tests. It may be merged once the database checks pass in CI.

## After the review (main session)

Not rechecked by the reviewer.

- **1, former customers:** fixed. An operator can't start a trial for a customer whose subscription is cancelled or overdue, also not with a confirmation. `ACTIVE` gives them access.
- **2, paying during a trial:** fixed. The Billing page now asks Stripe by itself after a payment, like the paused screen.
- **3, closed or deleted meanwhile:** fixed. If the deletion was requested while Stripe was asked, the subscription is cancelled and recorded, as in the webhook (`services/lateCancel.ts`, moved out of the route). An account that an operator closed stays closed.
- **4, missing tests:** added, except the race between pausing and paying on a real database (CAL-270).
- The "Choose a plan" button in the trial's banner has readable text now.
