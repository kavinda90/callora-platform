# CAL-126 — security review

One section per PR. Plan: `docs/plans/CAL-126-domain-verify.md`.

## PR (a)

Branch `cal-126-domain-verify` (336c7aa) vs `origin/main`: criteria 7 to 16 and 23, with CAL-042 and CAL-046. Reviewer: security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES

No customer request, Resend event or job lifts a suspension, and no domain sends cold, outreach or campaign email without all three DNS flags. This held on a real Postgres too.
There are four Low findings. **Fix finding 1 before the merge if you can:** when two operators save within the same few milliseconds, one can lift the suspension the other just saved. Nothing blocks the merge.

Paths below are under `services/notification-service/src/`.

### Verified by running
Suites and changed copies ran in a copy outside the repository, with fake keys and stand-ins for every vendor. The Postgres was my own (17.6, port 54392), with the repository's migrations. It is stopped and deleted.

| Check | Result |
|---|---|
| Notification suite, unchanged | 1,103 pass |
| Typecheck of notification-service | Clean |
| 21 tests on real Postgres, with the real routes, daily job and penalty | Suspensions hold; findings 1 to 3 seen |
| 150 rounds of daily job, bounce, complaint, customer verify, operator verify and a suspension at once | The suspension stayed every time, with exactly one audit row for it |
| 35 conditions removed or weakened, one at a time | 25 make a test fail, 10 don't: finding 4 |
| 10 of the 35 again, on real Postgres | 9 fail there. The tenth is redundant (see finding 4) |

### Answers to the questions
**1. Who can change a `SUSPENDED` domain, or make an unverified one send.** Only the operator's Patch. No other service writes this table, in code or raw SQL.

| Write to `coldEmailDomain` | Can it lift a suspension or skip verification? |
|---|---|
| Create, both routes | No. Always `PENDING_DNS`, and the name is unique |
| Verify, both routes | No. `COOLDOWN` and `SUSPENDED` get flags and check time only |
| Penalty (`lib/coldSendEvents.ts:162-180`) | No. Only `WARMING`, `ACTIVE` and `COOLDOWN` are stopped |
| Daily job (`workers/coldWarmupWorker.ts`) | No. Each write repeats the status it read |
| Good SNDS result (`:213`), send counter (`lib/senderPool.ts:211`) | No. They don't write the status |
| Operator's Patch (`routes/coldEmailAdmin.ts:225`) | Yes, by design. A sending status or `COOLDOWN` needs all three flags. See finding 1 |

Senders are chosen in two places, and both check status and flags: `allocateSender` (cold and outreach) and `ownsSenderAddress` (campaigns: send, schedule and the worker).
Automations, test sends and the AI's follow-up email use our own fixed address, so a suspended domain doesn't stop those. The plan says so.

**2. Races, run on Postgres.** One transaction held the row with an unsaved change. The other write waited, then checked the new values.
- **Penalty:** it lowers the score of a domain suspended meanwhile and changes nothing else. Three complaints at once all count and write one audit row. If its second write fails, everything rolls back, and a retry applies it once.
- **`changeDomain` with the clamp:** a failure in the clamp also undoes status and score. No reader saw a score outside 0 to 100, and increments add up.
- **Restore:** a cooldown extended meanwhile stays, and so does a suspension. If the flags are cleared meanwhile, the domain doesn't become `WARMING`.
- **Verify and Patch:** a suspension saved during the Resend call stays. A Patch to `ACTIVE` answers 409 if the flags are cleared meanwhile.

**3. Tenant isolation.** Correct. On Postgres, reading, verifying and adding a sender answer 404 for another customer's domain and for a pool domain. A stored sender of another organisation is never used; before this change it was.

**4. Criterion 23.** A customer with a suspended domain gets no pool sender, not even one stored on the recipient, while another customer still does (*run*). The lookup uses only the customer's own organisation, so it can't be used to block someone else.
Two ways around it remain: a new sign-up, and a subdomain of the suspended domain that they verify (Q5, CAL-130). A shared pool domain can still be stopped by one customer's complaints: older problem A.

**5. What customers receive.** The operator's `notes` and Resend's error text are gone from all domain routes, also on network errors.
- The rows still hold `resendDomainId`, `region`, score, caps, `rotationWeight` and `consecutiveBadDays`. The page shows score and caps. The others are internal but harmless: the Resend ID is useless without our key. A list of allowed fields in `forCustomer` would keep future columns from leaking.
- **The operator routes still return Resend's error body. That doesn't matter:** they need the operator token, the operator needs the reason, and the body is Resend's answer, not our request with the key. Other errors become a plain 500 (CAL-067).

**6. Audit rows.** One per status change, none without a change. They hold the domain, both statuses, the cause and the user's ID: no secrets, notes or email addresses.
A crash between the stop and its row costs only the row. The stop stays, but nothing adds the row later, and a second Patch writes none because the status is already set. That is the right order: a lost row is better than a lost stop.

**7. The cap race.** Real, but not a safety problem: finding 3.

**8. The tests.** They prove the main rules. Finding 4 lists the gaps.

### Findings from this change
**1. Low: a Patch can lift a suspension that another operator just saved.** `routes/coldEmailAdmin.ts:236-267`.
If the status changed since the read, the route reads again and repeats any Patch, not only a suspension.

*Run:* operator B sends `{status: "WARMING"}` for a domain in `COOLDOWN` while operator A saves `SUSPENDED`. B gets 200, the domain is `WARMING`, and the audit says `SUSPENDED` to `WARMING`. In the same way, `{status: "ACTIVE", notes: "x"}` on an active domain ended a cooldown that had just been saved.
The gap is a few milliseconds, and the audit row shows it. But B never saw the suspension, and nobody decided to lift it.

Fix: repeat only when the request sets `SUSPENDED`, or no status. Otherwise answer 409 `status_changed` at once.

**2. Low: the daily job can shorten a stop set by the operator.** `workers/coldWarmupWorker.ts:170-179`.
The end of the cooldown is computed from the row read before the Postmaster requests, which go one domain at a time, so the gap can last much longer than in finding 1.

*Run:* during that request the operator set `cooldownUntil` to 30 days on an active domain, with no status change. The job then wrote 24 hours. After that the domain can send again.

Fix: add `cooldownUntil: d.cooldownUntil` to the filter of that write. The job then skips the domain until the next day, and the operator's stop holds.

**3. Low: restore can overwrite a cap the operator just lowered.** `workers/coldWarmupWorker.ts:145-156`.
*Run:* the cap was 200, the operator set 0, and restore wrote 100. The gap is short, the result is at most half the old cap (or 20), and suspension isn't affected. The two other cap writes already have the filter.

Fix: add `dailyCapCurrent: d.dailyCapCurrent` here too. The restore then waits a day.
Also, a cap isn't a lasting stop even without a race: the daily ramp raises it again. Operators should use `SUSPENDED`.

**4. Low: ten conditions have no test that fails without them.**

| Removed | Matters on Postgres? |
|---|---|
| Cap filter of the ramp and of the halving (`coldWarmupWorker.ts:129`, `:106`) | Yes, *run* |
| Verified filter of restore (`:155`) and of Patch (`coldEmailAdmin.ts:262`) | Yes, *run* |
| Score and clamp in one transaction (`domainStatus.ts:108`) | Yes, *run* |
| Later end time kept by the Postmaster cooldown (`coldWarmupWorker.ts:174`) | Yes, by reading |
| Penalty's audit row only after the commit (`coldSendEvents.ts:181`, `:188`) | Yes, by reading |
| Status filter of the penalty's second write (`coldSendEvents.ts:173`) | No, the row is already locked |
| Organisation in the filter, and own keys last (`domainStatus.ts:93`, `:97`) | Not today: the ID is unique and no caller passes these keys |

The first four, and the later end time, can be tested on the fake database by changing the row between read and write. The transaction and the audit order need a real one.
The test that only one place writes the status reads this service only, and doesn't see a status passed in a variable.

### Older problems, with suggested backlog entries
Already filed, and seen again: CAL-130 (subdomains, release of domains), CAL-148 (other operator changes have no audit row, and the token names nobody), CAL-044 (late events).

**A. Medium: one customer can stop the pool for everyone.** `lib/coldSendEvents.ts:154-181`. *Read:* a penalty hits the domain that sent, whoever's email it was. Six complaints about one customer take a pool domain from 100 to 40 and stop it for 24 hours for every customer, and each further one extends the stop.
Entry: "Cold email: one customer's bounces and complaints put a shared pool domain into cooldown for all customers. Count them per customer and close the pool to that customer first. Before cold email goes live. security, architect → backend-dev."

**B. Medium: a customer can avoid penalties.** `routes/coldEmailDomains.ts:282-290`. *Run:* after deleting the mailbox, a complaint about an email it sent no longer lowers the domain's score, because the sent email loses its link to the mailbox. The customer can then add the mailbox again.
Entry: "Cold email: deleting a mailbox makes later bounces and complaints about its emails cost nothing. Keep mailboxes that have sent (mark them removed), or store the domain on the sent email. Before cold email goes live. security, architect → backend-dev."

**C. Low: a customer can undo an operator's pause of a mailbox.** `routes/coldEmailDomains.ts:251-280`. *Run:* the operator paused it, and the customer's `{status: "ACTIVE"}` got 200. Suspending the domain does hold.
Entry: "Cold email: a mailbox paused by an operator can be switched on by the customer. Record who paused it. security, backend-dev."

**D. Low: campaign results can show vendor error text.** `workers/emailCampaignWorker.ts:293`, `:313`, returned by `routes/emailMarketing.ts:518`. *Read.* Add to CAL-113: "also the error stored for each failed campaign email."

### Not checked
- Resend itself: what verify and read really return (plan, section 9). Postmaster and SNDS were stand-ins.
- Two copies of the daily job at once.
- Suites of the other services: this change touches no code there.
- The frontend, by reading only. Until PR (c) the page says "Verified" after every successful press, also for a suspended domain.
- PR (b), which is built elsewhere.

### Summary for the human
This does what it promises: a domain you suspend stays suspended until an operator lifts it, whatever bounces, customers or the daily job do, and unverified domains can't send. As planned, no cold email can go out until PR (c). It is safe to merge.
Findings 1 to 3 are rare timing cases, each with a small fix; finding 1 is best fixed now, because it touches the promise itself. Before cold email goes live, also deal with the older problems A and B: one customer's complaints can stop the shared domains for everyone, and a customer can avoid penalties by deleting a mailbox.

### After the review (main session)
- **Findings 1 to 3: fixed**, each with a test.
- **Finding 4:** the ramp, halving, restore, Patch and later end time now have tests. Open: the score and its clamp in one transaction, and the audit row after the commit, which need a real database. The redundant conditions stay as they are.
- **Older problems:** A is CAL-149, B is CAL-150, C is CAL-151, D is noted on CAL-113.

## PR (c)

Branch `cal-126c-verify` (2a80b88) vs 4474190: criteria 1 to 6, 17 and 18. Reviewer: security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES

A domain can send only after Resend has answered `verified` for it. No verify press or daily check lifts or shortens a stop that is running.
**Nothing blocks the merge**, because cold email stays off. Fix findings 1 to 4 before it is switched on.

### What I ran
In a copy outside the repository, with fake keys, the tests' fake database and a stand-in for Resend. The copy is deleted.

| Check | Result |
|---|---|
| Notification suite, unchanged | 1,348 pass |
| Typecheck, notification-service and frontend | Clean |
| 54 conditions removed or weakened, one at a time | 47 make a test fail, 7 don't: finding 6 |
| 12 probes: overlapping reads, odd answers, failed reads, many presses, job run twice | Below |
| Real BullMQ 5.76.4 on my own Redis, lock shortened to 2 seconds | Question 6 |
| Trial fixes for findings 2 and 3 | Probes come out right, all tests still pass |

**Only read:** the gateway, the pages in the browser, and organisation deletion. Real Resend and Postgres were not used.

### Answers to the questions
**1. Sending without "verified": only on an old answer.** *Run:* `Verified`, `verified ` (with a space), missing records and an unexpected shape never verify. Records that all pass don't either while the overall status is `pending`.
- 404 for everything (wrong Resend account) moves domains to `VERIFYING`, so mail stops. A rejected key changes nothing.
- `allocateSender` and `ownsSenderAddress` both need a sending status and all three flags.
- After Resend stops saying `verified`, a domain can send until the next successful read: a day normally, without limit if reads keep failing (finding 4).
- We trust the overall status even if single records say `failed`, and don't compare the domain name in the answer. That is fine: the Resend ID is our own and unique.

**2. Suspension and cooldown.** Neither is lifted or shortened directly. The overlap you describe is real for a cooldown: finding 2. A suspended domain only gets wrong flags; it stays suspended. A cooldown can also be avoided before it starts: finding 3.

**3. A failed read, then restore.** Yes, *run*: an expired cooldown returns to `WARMING` on the stored flags. Acceptable for one failed day, because the time is over, the limit is halved, and an `ACTIVE` domain is treated the same way. Not acceptable without an end: finding 4.

**4. Isolation and responses.** Correct. The route looks up and reads back with the organisation from the login. Removing that from the lookup makes two tests fail.
Customers get no notes and no Resend error text. `dnsRecords` holds the DNS records the customer must publish, with status. Unknown fields that Resend adds to a record are passed on, as the detail page already does.

**5. Abuse.** Partly covered, not enough: finding 1.

**6. The daily job.** One second per domain, plus up to 4 if Resend is slow: 1,000 domains take 17 to 83 minutes.
- **Long job:** *run*, 9 seconds with a 2-second lock and a second worker waiting: it ran once. The lock is renewed while the job waits.
- **Restart during the checks:** the job starts again from the beginning. Nothing had been ramped, so the ramp happens once (*run*).
- **Restart during or after the ramp, before the job ends:** the ramp runs twice, 100 to 140 instead of 120 (*run*). Halvings and score changes can repeat too. Older problem, and the longer checks come before it, so this change doesn't make it worse.
- **Two jobs at the same time:** ramped once (*run*).
- **Killed twice:** the job fails, and that day has no check, ramp or restore (*run*). It is safe, but nobody sees it on the page.

**7. Blocked, closed or deleted organisations.** Nothing is sent for them: every sending worker asks `isOrgBlocked`, which includes deleted and unknown ones. The check sends Resend only its own domain ID, and stores flags, a time and an audit row with the domain name.
The domains of a deleted customer stay with us and at Resend, and are now read every day. Add that to CAL-130 (see older problems).

**8. Messages.** The outcome comes from the row after the write, so "verified" always matches a domain that is ready, also after a lost race. Two texts are wrong: finding 5.

**9. Tests.** They prove the rules: finding 6 has no gap that affects sending.

**10. With a real Resend domain, before the switch:** see the end.

### Findings
**1. Medium, before cold email is switched on: one customer can use up our shared Resend request limit.** `services/notification-service/src/routes/coldEmailDomains.ts:150`.
The gateway allows 120 requests a minute for each **user**, not each customer. One press makes up to three Resend requests: 120 presses made 360 (*run*). More users, or many presses at once, multiply that. Opening the domain page (`:130`) adds one each time.

*Failure:* Resend answers 429. Other customers' checks and cold emails then fail. Password resets and billing email go by SMTP; our settings suggest `smtp.resend.com`, so they may share the limit. I don't know whether Resend counts them together.

Fix: put the existing `orgRateLimit` (`middleware/orgRateLimit.ts`) on verify, for example 5 a minute for each organisation, and on registering a domain. Give the detail page its own, higher limit. Its 429 needs a `message`, or the page shows only the general error. A separate Resend account or key for transactional email is the stronger protection.

**2. Low: an older "verified" can be saved over a newer "not verified".** `services/notification-service/src/lib/domainCheck.ts:58-76`.
*Run:* press 1 reads `verified` slowly, press 2 reads `pending` and saves, then press 1 saves. On a `COOLDOWN` domain the flags are true again. If the daily job can't read it, or press 1 lands between the job's own read and the restore, the domain becomes `WARMING` and can send. On a `VERIFYING` domain it becomes `WARMING` at once.

**Not needed for the merge.** Resend must change its answer within the few seconds of a request, the cooldown has already ended by then, and the next successful daily read corrects it.

Smallest fix: note the time just before each read, store it as `lastVerifiedAt`, and write only if the stored time is empty or not later (`lte`). *Run as a trial:* the newer answer wins in all these cases.

**3. Low: a customer can avoid a cooldown by being unverified while the complaints arrive.** `domainCheck.ts:67-74`, with `lib/coldSendEvents.ts:166-178`.
A penalty doesn't stop a `VERIFYING` domain, and a verified read makes it `WARMING` whatever its score.

*Run:* domain unverified, nine complaints, verified again: `WARMING` with score 10, the full limit of 100 and no cooldown. It can send at once. The customer must break their DNS until Resend notices, or it happens by itself in a DNS fault. The next bounce or complaint does stop it.

Fix: with a score under 50, go to `COOLDOWN` for 24 hours instead of `WARMING`. The daily job then restores it with half the limit. *Run as a trial:* works. The criteria need one line for it.

**4. Low: flags have no maximum age, and nobody is told when checks keep failing.** `services/notification-service/src/workers/coldWarmupWorker.ts:133-143`.
*Run:* after 30 failed daily checks an `ACTIVE` domain still sends. A changed answer format at Resend would cause this for every domain, with only a warning in the log.
Fix: report an error when most reads of a run fail, and treat a domain as unverified when `lastVerifiedAt` is older than, say, 7 days.

**5. Low: two messages aren't true.**
- A domain that is gone at Resend says "Still waiting for your DNS records" (`DomainActions.tsx:15`). Waiting never helps, and the page has no records to show. Fix: a separate outcome that asks the customer to contact us.
- "Your cold email waits until then" for a suspended domain (`page.tsx:56`): their other verified domains still send. Fix: "No cold email is sent from this domain until then."

**6. Low: seven removals that no test notices.** None lets an unverified or stopped domain send.

| Removed | Matters? |
|---|---|
| `describeVendorError` in the log of verify and of the job (two) | Yes: Resend's raw error would be logged |
| The operator check on the pool routes (`coldEmailAdmin.ts:35`) | Yes, older: no test calls them without the token |
| The 409 for a domain without a Resend ID | Little |
| Organisation in the read after the write, and in `changeDomain` (two) | No: the ID is unique and already checked |
| Start time in the restore's list | No: the write repeats it |

Fix: one test for each of the first two rows. A comment in `domainStatus.test.ts` also names `domainCheck.test.ts`, which doesn't exist.

### Older problems, for the backlog
- **Domains of deleted customers** (CAL-130): remove them at Resend and stop checking them. CAL-070 plans "retire tenant domains", but no code does it.
- **Daily job run twice after a restart:** record the day of the last ramp for each domain, so that a second run skips it. Low; needs a migration.

### With a real Resend domain, before the switch
1. Press Verify with correct DNS: what the verify call returns, and what the read right after it says.
2. Remove the SPF or DKIM record: does the status change, to what, and after how long? **The most important test:** if Resend keeps saying `verified`, the daily check protects nothing.
3. A short DNS fault: does a good domain lose `verified`?
4. A deleted domain gives 404. A wrong key, and one without access to domains, gives 401 or 403.
5. The real answer passes our format check, including tracking or receiving records.
6. The request limit, and whether SMTP and the API share it (finding 1).
7. Whether Resend refuses mail from a domain that isn't verified.

### Summary for the human
A sender domain now becomes ready when Resend confirms it, and is checked again every day. Suspensions hold, a running cooldown can't be cut short, and customers can't touch each other's domains. It is safe to merge: cold email stays off, so no mail or call starts.
Before you switch cold email on, limit how often Verify can be pressed, because one customer could otherwise slow down email for everyone. Fix the three small gaps in findings 2 to 4 as well, and try the seven points above with a real domain.

### After the review of PR (c) (main session, 2026-12-25)
All six findings are fixed in this PR.
1. For each organisation: verify and registering 5 a minute, the detail page 30, with a message.
2. Each read notes its start time, stored as `lastVerifiedAt`. A read that started earlier than the stored one writes nothing.
3. A verified domain with a score under 50 starts with a 24-hour cooldown. A penalty saved during the read stops the change.
4. A domain without a successful read for 7 days, or ever, counts as unverified after the next failed check. An error is reported when more than half of a run's reads fail.
5. New outcome `gone`, and the text for a suspended domain is about that domain only.
6. Tests for the logs and the operator token.

A domain whose cooldown ends while it is unverified, and whose score is still under 50, cools down once more after it is verified. That errs on the safe side.

The older problems are in the backlog: CAL-130 and CAL-156. The checks with a real Resend domain are on CAL-030.
