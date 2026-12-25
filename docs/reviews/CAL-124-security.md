# CAL-124 — security review

Branch `cal-124-blocked-orgs` (cfbffaf) vs `origin/main` (ee81a99). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-124-blocked-orgs.md`.

**Verdict:** PASS WITH NOTES

I found no path that starts a new call, prospect email, search, number purchase or webhook for a blocked organisation, apart from the short gaps the plan names. Nothing that must go on was stopped.
**Finding 1 (Medium) should be fixed before cold email goes live:** a customer who is blocked in the middle of a large cold send, pays and resumes can stop cold email for every customer. Findings 2 to 4 are Low. Nothing blocks the merge.

## Verified by running
All runs used a copy of the branch outside the repository, fake keys, the tests' fake database and fake vendors. Finding 1 also used the real BullMQ on a Redis that I started and stopped.

| Check | Result |
|---|---|
| Test suites, unchanged | notification 984, calling 365, campaign 113, crm 143 pass; the three shared and guard files 114 pass |
| Typecheck of those four services | Clean |
| 42 checks removed or weakened, one at a time | 38 make a test fail, 4 don't: finding 4 |
| 250 cold emails queued, then blocked, paid and resumed | None sent while blocked, which is right. Afterwards cold email stops for everyone: finding 1 |
| Four ticks at once for one blocked organisation | One audit row for each paused item |
| Dunning email when the email allowance is used up | Not sent: finding 5 (older) |
| 18 code samples against the guard's pattern | 15 not seen: finding 3 |

## Answers to the questions
**1. Paths left open.** Checked by reading every caller, queue, schedule and internal route.

| Path | While blocked |
|---|---|
| Campaign, outreach, follow-up, demo and sandbox calls | Refused at the start of `initiateCall` (`vapi.ts:302`); real calls again in the meter, just before Vapi |
| Marketing, cold, outreach and automation email | Refused by the worker, the tick or the meter |
| Searches, number purchase, webhooks, scheduled AI | Refused before the request |
| API keys | `/api/v1` has three routes, all read-only. `PAST_DUE` keys still work, as planned |
| Calls in progress | Go on: transcript search, qualification, GHL note, transfer to a person |
| Requests already running | Finish: scoring the leads of one search, one batch of up to 100 emails, one dial |

**`book_meeting` is acceptable.** The invite goes from the customer's own Google or Outlook account to someone who has just agreed to a meeting. There is at most a handful, limited by the calls in progress, and it costs us nothing. Refusing it would break a promise made on the phone.
With GoHighLevel connected, the booking also goes there, and the customer's own workflows may message the prospect. For an organisation suspended for abuse, CAL-134 (hang up its calls) is the right answer.

**2. What must go on.** No file in billing, auth or platform changed, and `isOrgClosed` keeps its meaning, so Stripe events, dunning, usage reporting, number release, export and deletion behave as before. The tests cover opt-outs (spoken, link), replies, bounces, complaints, transcripts and call cost for all three statuses.

`evenIfBlocked` is used in one place. `/internal/send-email` isn't reachable from the internet in the production setup, but has no login of its own (CAL-082). Its callers are auth, billing, platform (an operator can type any address), campaign-service's mail to the customer, and `send_followup_email`.
**That last one is the only way it mails a prospect.** It is now refused in the tool itself (`callTools.ts:475`). It never passes an organisation, so the route can't refuse it; CAL-131 and CAL-053 cover that.

**3. `shared/src/quota/index.ts`.** Correct.
- The three statuses are blocked. Deleted and unknown organisations are too, and a new status doesn't compile until someone decides.
- A failed lookup throws, and every caller then stops without sending.
- Places, Gemini, API and call-spend usage is still recorded. Calls and email are refused before they are counted.

**4. Pauses.** Each one filters by organisation and by current status, so `SENT`, `COMPLETED`, `CANCELLED` and drafts stay as they are in notification-service. Audit rows hold ids and counts only. Two workers at once write one row.
A finished call campaign can become `PAUSED_QUOTA` if a second job for it is still queued (`campaignWorker.ts:63`). This is harmless: Start then finds no leads and completes it. Other customers: findings 1 and 2.

**5. Restart.** Nothing else starts by itself. The plan's gap (a campaign queued for the whole block) is real, so don't go live before CAL-081. Two things are intended: a block shorter than a minute may pass unnoticed by the ticks, and new events start new automation runs after payment.
I found no new way to contact someone twice. The known ones, two dispatches at once and a restart in the middle of a campaign, are in CAL-037 and CAL-081.

**6. Order in `campaignWorker.ts`.** Right, and better than before: a cancelled campaign of a blocked organisation ends `CANCELLED`, and the cancel mark is used up. The quota check now sits closer to the dial. Putting the old order back fails 6 tests.

**7. The seven files.** Nothing was lost. Compared with `origin/main`, the only lines removed, apart from comments, are four imports, three `isOrgClosed` checks replaced by the stricter `isOrgBlocked`, the inline pause that became `pauseColdSequence`, and the meter call that gained `evenIfBlocked`.
Still there: the deletion checks (CAL-070), the sender check, `formatFrom`, "already mailed" and finishing by stored sends (CAL-119). The diff touches no line of CAL-092 or CAL-093, and the older tests pass.

**8. The guard test.** Useful, but it can be passed by: finding 3. One reason is misleading: `vapiClient.ts` says "its callers are listed", but `vapi.ts`, which places every call, is not in the list.

**9. The tests.** They prove the change: finding 4 lists what they miss.

## Findings from this change
**1. Medium: after a block, one customer can stop everyone's cold email.** `services/notification-service/src/workers/coldSendWorker.ts:86-89`, with `coldSequenceTickWorker.ts:91` and `lib/queue.ts:76`.
A queued job that finds the organisation blocked ends and leaves its recipient due. BullMQ keeps the finished job's id, so after the resume the tick can't queue that step again, but it still picks the recipient first. A tick takes the 250 oldest.

*Run:* 250 jobs were queued, then came `PAST_DUE`, a payment and a resume. In the next four ticks no job ran and customer A's email didn't go out. Without the block, A's email went out in the first tick.
Ids are removed after 7 days, but only when another cold job finishes. If all are stuck, none does, and it doesn't end by itself.

The cause is older: a customer who pauses and resumes gets the same result (*run*), and other delayed steps take the same route (*read*). The block adds a common trigger, and the plan's "late, not lost" (section 13) misses the effect on others.
Fix, both parts: remove finished cold jobs at once (`removeOnComplete: true`), and let `coldSendDispatch` skip a job whose step is no longer the recipient's current one, or a job queued late could send a step twice. *Run:* with the first part, A's email goes out in the second tick. CAL-081 PR 2 plans the first part; do it here or put both before cold email goes live.

**2. Low, grows with customers: the pause reads everyone's work twice a minute.** `services/notification-service/src/lib/pauseBlockedOrgs.ts:83-99`. It loads all running sequences, campaigns and automation runs of all customers, then asks who is blocked.
By Prisma's documentation, `distinct` is applied in memory, so every running automation run is loaded, and that table has no index that starts with `status`. If any of these reads fails, no customer's cold or outreach work runs in that tick. *Read, not measured.*
Fix: start from the blocked organisations, which are few, and look up only their running work.

**3. Low: a new sender can get past the guard test.** `tests/blocked-org-guard.test.ts:14-15`.
- **Not seen** (*run*): `axios({...})`, `vapi.post()` on an axios instance, `https.request`, `net.connect`, `new Twilio()`, `sendEmail()`, `createCall()`, `initiateCall()`, `fetch` under another name, and a vendor address that contains `/internal/`.
- **Hidden code:** the text `"*/*"` or `"image/*"` counts as the start of a comment, so everything up to the next `*/` is skipped. Four files contain `"*/*"` today.
- **Listed files:** a second sender in a file that is already listed is never noticed, and the check only has to appear somewhere in the file.

Fix: add these forms, list importers of `sendEmail` and `createCall`, and strip comments with the TypeScript scanner. The meter still stops any new call or email that is metered.

**4. Low: four safeguards have no test.** *Run:* with each removed, all tests pass.
- The organisation filter when pausing sequences (`pauseBlockedOrgs.ts:42`, `:50`) and call campaigns (`campaignWorker.ts:63`). The ids come from our own rows, so this only matters for a job with the wrong organisation.
- "A failed audit row doesn't undo the pause" (`pauseBlockedOrgs.ts:31`, `campaignWorker.ts:79`). Without it, a failed audit write would end the campaign as `FAILED`.

Fix: one test with a job that names another organisation, and one with a failing audit write, for each service.

## Older findings, with suggested backlog entries
**5. Medium: a customer who has used up the email allowance gets no payment reminder.** `services/notification-service/src/routes/send.ts:111-146`, called by `services/billing-service/src/workers/dunningWorker.ts:190-205`. *Run:* for a `PAST_DUE` organisation at its monthly limit, or without a subscription, the dunning email is skipped, and the answer is 200, so billing logs nothing. The reminders also use up the customer's allowance.
Entry: "Our own email (dunning, operator sends) must not be refused by or counted against the customer's email allowance. Before go-live, with CAL-054. bug, money, backend-dev."

**Finding 1's cause.** Entry, if it isn't fixed here: "Cold email: a delayed step keeps its job id, so it isn't queued again and can fill every tick for all customers. Remove finished jobs at once and skip a job whose step isn't current. Before cold email goes live, with CAL-081 PR 2. bug, backend-dev."

Already filed, and seen again: CAL-131 and CAL-053 (the AI's follow-up email), CAL-082 (internal routes without a login), CAL-076 (trials that never expire, so they are never blocked), CAL-037 (job ids, two dispatches), CAL-081 (repeats, the queued campaign).

## Not checked
- Real Postgres: two workers at once were run only on the fake database, and I didn't measure finding 2.
- Any vendor, and what Google, Outlook or GoHighLevel send after a booking.
- The frontend: I read the three small changes and ran nothing.
- The suites of auth, billing, lead, platform, analytics and the gateway, which have no code change here. Lead and billing do use the changed quota file.

## Summary for the human
The change does its job: an overdue, suspended or cancelled customer stops calling, emailing, searching and buying, while payments, our own email, opt-outs and the results of calls already placed go on. Nothing from earlier work was lost in the seven files. It is safe to merge.
Before cold email goes live, fix finding 1: if a customer is blocked during a large send and then pays, their stuck emails can hold up everyone else's. Before go-live, also make sure payment reminders still go out when a customer has used up the email allowance (finding 5), and don't go live between this and CAL-081.

## After the review (main session)
- **Finding 1: fixed**, both parts. Finished `cold-send` jobs are removed at once, and `coldSendDispatch` skips a job whose step isn't the recipient's current one. New tests fail without either part. Three older tests got `currentStep: 0` in their sample data, which the real column always has. Not run again with real BullMQ.
- **Finding 4: fixed.** Tests for the organisation filter and for a failed audit write, in both services.
- **Finding 3:** the misleading reason is corrected; the rest is CAL-137, with finding 2.
- **Finding 5:** CAL-136, before go-live.
- Older and still open: a cold step that failed three times keeps its job id and stays due (noted on CAL-081).
