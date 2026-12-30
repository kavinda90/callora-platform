# CAL-287 part 1 security review: judging missed calls later

**Verdict: PASS WITH NOTES.** No call is judged or emailed twice, and no customer's data reaches another. Fix finding 1 before merging, because it makes the customer's numbers wrong. Settle 2 and 3 before go-live.

Branch `cal-287-judge-missed-calls`, commit 25fafce, reviewed 2026-12-29 against `origin/cal-301-call-back-email` (7a4faee).
Run: all tests of campaign-service (637), notification-service (2,724), calling-service (1,787) and the root tests (1,782), all pass; type checks of the three services, clean. Two short trials with the real worker on the test database stand-in (findings 1 and 4), removed afterwards.
Not run: anything against a real database, so what is said about load comes from reading the code. No call was made and no email was sent.

## What was checked

| Question | Result |
|---|---|
| Judged or emailed twice? | No. The claim is taken in one database step before the AI is asked, also with two processes, or the job and the round at once. An answer that doesn't come keeps the claim, so a deploy in the middle can lose one verdict but not repeat it |
| Quota and spend | lead-service checks the month's AI limit and reserves money before each request. After the first "no room" the customer's round ends |
| A trial's money | A late verdict reserves one cent of the trial's $1.50, and a trial has at most 25 calls. See 5 for outages |
| Tenant isolation | The claim, the lead and the request all carry the same customer. A call whose lead belongs to someone else is skipped, and a wrongly linked campaign isn't named |
| Opt-outs | No email, no new contact, and the do-not-call status stays. The conversation is still judged, as for a normal call |
| Deletion | Skipped at the start of the round, checked again by lead-service before the AI is asked, and again before the email. If the erase runs while the AI answers, the summary can still be written to the call, as before this branch (CAL-106) |
| Flood of emails | At most 20 a round, so 80 an hour, to one admin, only for qualified leads. See 3 |
| Older verdict over newer facts | The lead's score and status stay if there was a newer conversation. The email doesn't look at that, see 2 |
| Normal calls after `judgeCall` was pulled out | Same order and same checks. The one difference: a call judged more than a day late gets the new wording |
| Holding up campaigns | No. The round runs outside the campaign queue |

## Findings

### 1. Medium: a demo call judged late counts as a qualified lead
`services/campaign-service/src/workers/missedCalls.ts:34`, `services/lead-service/src/routes/internal.ts:147`

A demo's lead stays NEW until it has been judged and only then becomes CALLED, so that lead-service can't make it QUALIFIED (CAL-208). When the AI had no room, the job has already set it to CALLED. The late verdict then makes it QUALIFIED. I tried it: the demo's lead ended as QUALIFIED.
*Scenario:* a customer calls their own phone as a demo while the limit is used up. Later their dashboard shows a qualified lead that is themselves. No email is sent and no contact is made.
*Fix:* leave demos out of the round, or have lead-service never change the status of a demo's lead. Add the test.

### 2. Medium: the email can say "qualified" after a newer conversation said no
`services/campaign-service/src/workers/callCompletedWorker.ts:357`

lead-service keeps the newer score and status but still answers with the old call's verdict, and the email and the "first qualified lead" milestone follow that answer. This could happen before, but rarely. Now the verdict can be weeks old.
*Scenario:* on the 20th someone is interested, and the call isn't judged. On the 28th they say no, and that call is judged. On the 1st the admin gets "qualified (9/10)" and calls them.
*Fix:* no email and no milestone if the lead has a newer finished conversation. Better still, don't judge such a call at all, which also saves the money.

### 3. Medium: old calls can use up the new month before the new ones
`services/campaign-service/src/workers/missedCalls.ts:17`

A round has a limit, but nothing limits the total: up to 1,920 old calls a day. They use the same monthly AI limit and the same daily spending limit as today's calls, lead scores and campaigns. Money: up to 80 cents an hour, about $19 of the standard $100 a day.
*Scenario:* a customer misses very many calls in December. In January the old ones take a large part of the new limit, so it is used up earlier again, and January's calls are missed in turn.
*Fix:* stop late judging once, say, half of the month's AI limit is used, and take the newest calls first. D-037 allows late judging but doesn't say how much of the new month it may take, so Kavinda should confirm the share.

### 4. Low: an erased conversation can be judged
`services/campaign-service/src/workers/missedCalls.ts:50`

"[REDACTED]" counts as a conversation. I tried it: it is sent to the AI. For a customer being deleted nothing runs, so this needs a deletion that was called off after a conversation had been erased. The verdict would then be about nothing.
*Fix:* skip calls whose transcript is "[REDACTED]".

### 5. Low: during an outage of the AI, money is reserved and verdicts are lost
`services/lead-service/src/routes/internal.ts:111`, `services/campaign-service/src/workers/missedCalls.ts:53`

The money is reserved before lead-service notices that the AI is switched off after several failures. Each round then costs each waiting customer one cent for nothing, which matters most for a trial's $1.50. And if the request fails or takes longer than 60 seconds, that call is never judged, while the round goes on with the customer's next one. It can lose up to 20 calls this way, and take 20 minutes for one customer.
*Fix:* check that the AI is available before reserving, as the lead search does. End the customer's round when a request gets no usable answer.

### 6. Low: the search for waiting customers reads more than it needs
`services/campaign-service/src/workers/missedCalls.ts:63`

The installed Prisma version removes duplicates itself, after reading every matching row. The index covers the state and the date, but not the kind of claim, so released calls and emails of 35 days are looked through too. This is fine now, and slow with very many missed calls.
Calls that can't be judged, such as those of deleted leads, also stay at the front of the list. With 1,000 of them, the customer's other calls wait until those are 35 days old.
*Fix:* group by customer in the database, and mark a call that can't be judged as done so that it leaves the list.

## Do the tests prove what they say?

Yes: refused, then judged once with the day of the call; one question per customer without room; 20 a round; another customer's lead, a deleted lead, an overdue customer and one being deleted are left out; an opt-out gets no email. The test for "always refused" shows that the round goes on to the next call.
The change to the older tests only adds a date to the calls.
Not tested: a demo (finding 1), a newer conversation (2), an erased one (4), and two rounds at the same moment. I read the last one, and the claim covers it.

## Recheck of CAL-301

Reviewed: commit 7a4faee. **Still PASS WITH NOTES, and nothing left stands in the way of merging it.**

| Finding | Now |
|---|---|
| 1. Opt-out after asking for a call back | Solved for the same call: the open task starts with "Don't call" and no email is sent. Still open (Low): an opt-out in a later call, or one entered by hand, doesn't mark an earlier task, because only a call that itself has a call-back request is looked at |
| 2. Sending holds up calls | Solved: a limit of 20 seconds, and all admins at the same time |
| 3. No second try | Solved: one claim per admin, given back only if the email was certainly not sent. An admin who has it doesn't get it again, and the call isn't judged again |
| 4. A caller's words | Solved: marked as not checked, and web addresses are taken out |
| 5. Wording | Solved: it says that they asked for a person |

## Summary for the human

Calls that weren't judged because the AI limit was used up are now judged later, once each, and only for the right customer. Before merging, demo calls must be left out, or a customer's own test shows up as a qualified lead. Before go-live, an admin must not be told that a lead is qualified when a newer conversation said no. You should also decide how much of a new month's AI usage old calls may take; I suggest at most half. The call-back email from CAL-301 is ready to merge.

## After the review (main session)

- **1, 2, 4:** fixed: demos, erased conversations and leads who have talked since are left out.
- **3:** fixed: the newest calls first, and only while less than 80% of the month's AI limit is used. Not half: calls missed because of a daily spending cap late in a month would then wait for the next one, and judging every call of a plan takes far less than the limit.
- **5:** a round stops after three calls without an answer, or three customers in a row whose calls can't be sent. A verdict that is lost after the request stays lost (D-012).
- **6:** fixed: grouped by the database, and only calls that can be judged count.
- **Tests** added for these and for two rounds at once.
- **CAL-301, finding 1:** a later opt-out doesn't mark an earlier call-back task: CAL-302.

Not rechecked by the reviewer.
