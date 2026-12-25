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
