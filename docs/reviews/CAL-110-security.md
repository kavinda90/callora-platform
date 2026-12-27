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

## Re-review
Commit f82508f, 2026-12-26, same reviewer and method. Line numbers are those of the new `usageReporterWorker.ts`.

**Verdict:** FAIL. The five findings are fixed as described, and both earlier cases now bill the right amount (*run*). But Redis can still be emptied at two
other moments with the same result: a whole month billed again. Both have small fixes. R2 and R3 were already in the first commit and I missed them;
answer 1 above, on a crash while the count is being started, holds for a crash but not for Redis losing its data.

### R1. Medium: Redis emptied between reading and saving the round's time
`:108-112`. The time is read, Redis is emptied, and the save puts the time into an empty Redis. Every organisation then has a time but no total, which counts
as 0. *Run:* two organisations with 100 each: both billed 200. The window is milliseconds, but it affects everybody at once.
*Fix:* save it only if it still exists: `set(ROUND_KEY, now, "XX")`. *Run* with this change: 100 each.

### R2. Medium: Redis emptied while a new count is being saved
`:118-121`. Totals saved before the loss are gone, but the round's time is still written at the end. *Run:* the organisation saved first is billed 200 for 100.
A new count mostly runs just after Redis lost its data, so a Redis that restarts twice is enough.
*Fix:* save all totals and the round's time in one `MULTI`.

### R3. Low: an answer that got lost, then a day without reaching Stripe
`:66`, `:112`. If Stripe took a report but the answer was lost, it counts as failed and is tried again under the same key. The hourly rounds keep the round's
time fresh, so nothing notices when that key is over a day old. *Run:* 50 used, the answer lost, 25 hours of failed connections: 100 billed.
*Fix:* save when a key was first tried (`SET … NX`, before sending). If that is over 23 hours ago, save the total, log it and send nothing.

### R4. Low: a missing meter item now loses usage without a trace
`:39`, `:66`; `services/stripe.ts:493`. "No meter" also covers a price that is set but whose item isn't on the subscription, for example because attaching
it failed (`stripe.ts:448-451`) or the price id is wrong. *Run:* 495 used while the item was missing, then attached: none of it is billed and nothing is
logged. Before the fix it was sent later. *Fix:* log a warning with organisation, meter and quantity if a price is set but the item is missing.

### R5. Low: a new count can start from usage read too early
`:80`, `:108`. The usage is read before the round's time. *Run:* one round reads 103, another sends up to 105, then Redis is emptied: the count starts at 103
and 2 are billed twice. It takes two rounds at once and a loss of Redis in the same moment. *Fix:* read the round's time first, then the usage.

### Checked, no finding
*Run:* a new count beside a normal round (bills too little, never twice); a new count that fails halfway (done again); a copy with a recent round time and
older totals (Stripe refuses the keys, 9 billed for 9). *Read:* the script only raises totals; I didn't try it on a real Redis. An unreadable time starts a
new count, so reporting never stops for good, except as in R4. All 703 tests of billing-service pass, and it typechecks.

### Summary
The fixes work, and what is left is rarer than before. R1 and R2 should still be closed before merging, with a test each: each takes a few lines, and both can
bill a whole month twice. R3 to R5 can follow, but R3 and R4 belong before the first metered price is set.

## After the re-review (main session)
R1 to R5 are fixed: the round's time is only refreshed if it is still there; a new count saves all totals and the round's time in one script (tried on a real Redis, also with 20,000 totals); a report without an answer is given up and logged after 23 hours, unless the look-up failed and nothing was sent; a subscription without the item of a priced meter is logged; the round's time is read before the usage.

## Third review
Commit cfd292d, 2026-12-26, same reviewer and method.

**Verdict:** PASS WITH NOTES. R1 to R5 are fixed and nothing blocks merging.

*Run* again: R1 and R2 bill 100 each, R3 bills 50 once and goes on with later usage, and R5 bills nothing twice. Redis emptied before or after each step of
a report never bills too much. Two rounds at once: 7 for 7. A look-up that fails for 40 hours: all 50 are still billed afterwards.
*Read:* the "tried" mark can't stop billing for good. After 23 hours the total is raised, so the next report starts from another number and gets a new mark.

### Notes
1. **Low, run: the marks pile up in Redis.** `usageReporterWorker.ts`, `KEEP_S` on `triedKey`. Each report leaves a mark for 70 days: 480 after 20 days of hourly
   usage, for one meter. That is up to about 3,400 per organisation with two meters, roughly 1 MB by estimate, and Redis has 256 MB in production. They are
   also written while no metered price is set. *Fix:* keep a mark for 2 days. After 23 hours without a round the count starts again anyway.
2. **Low, run: usage is given up although nothing was sent.** If the Stripe key can't be read while the item is cached, `reportUsage` throws and the mark stays.
   After 30 such hours 45 of 55 weren't billed. It is logged, and follows the rule. *Fix:* call `ensureStripe()` inside the `try` of the look-up.
3. **Low, read: an old copy of Redis and an outage together.** A copy 20 to 23 hours old may lack the mark of a report sent since. If Stripe then can't be reached
   until its key is over a day old, that report is billed twice. Too unlikely to hold up the merge; no change needed.

All 707 tests of billing-service pass, and it typechecks. I didn't try the script on a real Redis.

## After the third review (main session)
Notes 1 and 2 are fixed: a mark is kept for two days, and a Stripe key that can't be read counts as a failed look-up. Note 3 stays, as the reviewer suggests.
