# CAL-125 security review, part 1: a payment during the overdue job

Branch `cal-125-overdue-race`, commit 10ef1e3 against `origin/main`. Reviewer: security-reviewer, 2026-12-27. Plan: `docs/plans/CAL-125-overdue-race.md`.

**Verdict:** PASS WITH NOTES. It can be merged. A customer who pays while the job runs ends as `ACTIVE`, in either order. All findings are Low.
This closes the CAL-125 point that `docs/reviews/CAL-246-security.md` asks for before phone numbers are bought. Cancelling at Stripe is left to Kavinda, as planned.

*Run* means the real job and billing-service's real `syncSubscription`, together on a private Postgres 17, with Stripe replaced by a stand-in. *Read* means by reading only.

## Payment and job at the same time (*run*)

| What happens | Organisation and subscription end as |
|---|---|
| The payment is saved after the job read its list | `ACTIVE` both, no audit row. The old code ended with `CANCELED` both |
| The payment has written one or both rows, but not committed, when the job closes the customer | `ACTIVE` both; the job waits, then takes its change back |
| The job has written one or both rows, and the payment waits for it | `ACTIVE` both, with an audit row for the short closing |
| The payment comes after the job | `ACTIVE` both |
| A trial is paid while the job marks it as expired | `ACTIVE` both |
| 200 payments at random moments during 25 runs | `ACTIVE` both, all 200; no error and no deadlock |

Each check is part of the `UPDATE` itself, so Postgres looks at the newest row after waiting. Both sides write the subscription first, then the organisation.

## Findings

### 1. Low: a customer whose row is locked for more than five seconds stops the job for everyone after them
`trialExpiryWorker.ts:37`, `:144`. *Run.* The transaction has Prisma's limit of five seconds. With one of three customers locked for seven, the first was closed, the second failed cleanly, and the third
wasn't looked at. The old code waited and closed all three. The queue tries this job once, so the rest wait until the next day; that run then closed both.
The same happens if a deletion erases the customer at that moment. It locks the organisation first and then the subscription, so the two can deadlock (*run,* with the deletion's order of locks).
Postgres stops one of them. Nothing is left half written by the job, and either can be repeated. It needs a deletion that began after the job read its list.
*Fix:* catch and report an error for each customer, and go on with the next.

### 2. Low: no test notices if the job closes a deleted customer
`:40`, `:124`. *Run:* without `gdprDeletedAt: null` in either `UPDATE`, all 538 tests stay green. The code is right.
*Fix:* one test for each, where the deletion is marked after the list was read.

### 3. Low, not in this change: the dunning job has the same race
`services/billing-service/src/workers/dunningWorker.ts:125-130`. *Read.* It sets the organisation to `SUSPENDED` or `CANCELED` without checking whether it is still overdue. After `SUSPENDED` no payment opens
the account again. Nothing creates dunning rows today, so it can't happen yet (CAL-111).
*Fix:* add it to CAL-111: before dunning is started, make that write depend on `PAST_DUE`.

## Checked, no finding

- **Nobody escapes for good:** the condition in the `UPDATE` is the same as in the list, so whoever is skipped and still overdue is in the next list (*run*). An overdue customer can't move their own date by saving
  settings, since those routes refuse them (*read*). Each failed charge moves it, as before and on purpose.
- **Customers without a subscription** are closed as before (*run*).
- **Another customer's failure** leaves those already closed as they are, and the failing one unchanged (*run*). See finding 1 for those after it.
- **Payment events:** a sync that isn't itself about a payment leaves an already closed organisation closed, while its subscription becomes `ACTIVE` (*run*). That is billing's rule from before; the event of a payment opens both.
- **Tests:** they fail as they should without the check of the status, without the 14 days, without taking the subscription back, without the transaction, and without the trial check (*run*).
- **Rest:** no migration, email, call, charge or new log of personal data. Every write names one organisation. No off-limits file.

Tests run: campaign-service 538 passed.

## Summary for Kavinda

This can be merged. Someone who pays at the very moment our daily job closes overdue accounts now stays a customer. In rare cases one stuck account can delay closing the others by a day.
You still have to decide whether we also cancel the subscription at Stripe when we close an account; until then a closed customer may still be charged.

## After the review (main session)

Fixed, not looked at again by the reviewer: 1 (an error is reported and the next customer is still closed) and 2 (tests). 3 is noted at CAL-111.
