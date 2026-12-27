# CAL-110 security review: usage is reported to Stripe once

Branch `cal-110-usage-report`, commit 3ee35e8 against `origin/main`. Also covers CAL-116. Reviewer: security-reviewer, 2026-12-26.
No separate plan: the backlog rows and the commit describe it.

**Verdict:** FAIL. Findings 1 and 2 still bill the same usage twice, which is what this branch is meant to end. Both fixes are a few lines.
Nothing is billed wrongly today, because no metered price is set in production, and finding 1 is not worse than on main.

*Run* means the real worker and `reportUsage` with a fake database, Redis and Stripe. The fake refuses a reused key with other parameters, as Stripe
documents. *Read* means by reading only.

## Findings

### 1. High: Redis emptied in the middle of a round bills a whole month again
`services/billing-service/src/workers/usageReporterWorker.ts:91`, `:44-47`. "Started" is read once, at the start of the round. If Redis loses its data after
that, each organisation still to come has no saved total, which counts as 0. The key for 0 was used at the beginning of the month, so after a day Stripe no
longer knows it. *Run:* two organisations with 100 each, reported two days earlier; Redis emptied between them: the second is billed 200.
*Read:* the connection waits for Redis to come back and repeats the read, so replacing the container during a round is enough.
*Fix:* read both keys in one command for each report, `mget(STARTED_KEY, key)`, and send nothing if "started" is missing. The next round then starts the
count again.

### 2. Medium: two rounds at once can lower the saved total, and the difference is billed twice
`usageReporterWorker.ts:49-51`. After "already reported" the round saves its own total, even if another round has saved a higher one. *Run:* one round reads
5, another reads 7, reports and saves it; the first is refused and saves 5; an hour later 2 are sent again: 9 billed for 7. It takes a stalled job that is
picked up again, or two processes during a deploy. Normally there is one process with one job at a time.
*Fix:* never lower a saved total: write it only if it is higher than the stored one, in one step (a short Lua script).

### 3. Low: a Redis copy older than a day bills again what was sent since
`usageReporterWorker.ts:91`, `:47`. *Read:* within a day Stripe refuses the reused keys, as intended. An older copy still has "started", and its keys are
forgotten. Redis's own snapshots are normally at most an hour old, so this needs a restore by hand or snapshots that have been failing.
*Fix:* write the time to "started" every round, and start the count again if it is more than 23 hours old.

### 4. Low: usage dropped after a Stripe error leaves no trace
`services/billing-service/src/services/stripe.ts:501`, `:508`; `usageReporterWorker.ts:50-52`. Stripe also keeps the answer to a request that failed with a
500. The next try carries a new timestamp, so it is refused as a reuse, and the worker takes that for "reported". *Run:* 50 used, Stripe answers 500, 60 an
hour later: nothing is ever billed, and the refusal is only counted as skipped. This follows the rule (too little, never twice). It costs about two hours of
usage per organisation, or everything so far if it was the organisation's first report.
*Fix:* log a warning with organisation, meter and quantity when a report is given up, so that it can be corrected by hand.

### 5. Low: usage from before a subscription can be billed, now for last month too
`usageReporterWorker.ts:45`, `:50`. An organisation without a subscription, or a meter without a price, gives "failed" and saves nothing. When the
subscription or the price arrives, the whole current month is sent. That was already so on main. New: last month is sent too, if the count was started
in it. *Run:* count started at 100, 500 at the end of December, subscribed on 3 January: 400 of December are billed.
*Fix:* save the total when the reason is "no stripe subscription" or "no item id". Settle this before a metered price is set: on that day it affects
every subscribed organisation.

## Answers

1. **Crash at each step.** Before sending: sent next time. After sending, before saving: refused by the key, so only usage since then is lost. While the
   count is being started: "started" is written last, so it is done again.
2. **The key.** *Read,* stripe 17.7.0: a reused key with other parameters is `StripeIdempotencyError`. The package tries twice more after a dropped
   connection, 409 or 5xx, with the same key and body, so that can't bill twice. I couldn't confirm which type Stripe gives a key that is in use. As one type
   it counts as reported, as the other it is tried again under the same key; neither bills twice by itself.
3. **First run after the deploy.** It sends nothing and loses at most the usage since the last report.
4. **Months and time zones.** The period comes from the database row, and the months are worked out as in `shared/src/quota`. No time zone is set in the
   compose files, so all are UTC. An organisation whose first usage falls after December's last report isn't billed for it (chosen, and tested).
5. **A total that goes down.** Nothing is sent until it passes the old one. An operator's quota credit lowers it
   (`services/platform-service/src/routes/quotaCredit.ts:68`); the customer then also gets that much usage free, never billed twice.
6. **Callers of `/internal/usage/report`.** Only `notification-service/src/lib/coldEmailBilling.ts:90`, which treats 409 and 500 alike: it logs the status and
   goes on. Already so on main: it reports 1 per organisation and hour, however many emails were sent, so too little is billed.
7. **Stripe's text.** None reaches logs, Sentry or answers: the reasons are fixed, the log has only type, code, status and request id, and `reportError`
   passes on only name, code and stack positions.
8. **Tenants.** The worker covers all organisations on purpose. The subscription and the key are both chosen by the row's own organisation.

Off-limits files: none changed. No secrets, migrations or dependencies. *Run:* all 698 tests of billing-service pass, and it typechecks.

## Summary

The new design is sound: a saved total per month, and a key made from that total, stop most double billing, and one organisation's error no longer stops the
others. Two gaps remain. If Redis is emptied while a round is running, the rest of that round can bill a whole month again, and two rounds at the same time
can bill a small part twice. Both should be fixed, with a test each, before merging. Finding 5 needs a decision before metered prices are switched on.

## After the review (main session)
All five are fixed:
1. Each report reads the time of the last round and the saved total in one command, and sends nothing if the first is gone.
2. A small Redis script saves a total only if it is higher than the stored one (tried on a real Redis).
3. Each round saves its time first; after 23 hours without one the count starts again.
4. Usage that isn't sent again is logged with organisation, meter and quantity.
5. Usage from before there was a subscription or a metered price is never sent.
