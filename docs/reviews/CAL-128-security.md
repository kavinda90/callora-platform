# CAL-128 security review: marketing campaigns and automations respect the spend cap

Branch `cal-128-spend-cap`, commit 3030b5e against `cal-219-first-email`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged while both features are off. Fix finding 1 before campaigns are switched on.

*Run* means the tests, or cases and changes tried on a temporary copy with the fake database, mail server and billing. *Read* means by reading only.
No real database or vendor was used. Paths are in `services/notification-service/src/`.

## Findings

### 1. Medium: a campaign is paused although the cap has room, and with a small cap it never sends
`workers/emailCampaignWorker.ts:404-411`. The whole chunk is reserved or nothing, and people who opted out are counted in it.
- *Run:* cap of 50 cents, 130 people, resumed on three days: paused each time, 0 emails sent. An admin can set a cap below 100 cents.
- *Run:* 90 of 100 people opted out, room for 50: paused, and the other 10 got nothing.
- *Run:* everybody left has opted out, room for 2: paused instead of SENT.

With a normal cap, up to 99 cents of each day stay unused.
*Fix:* leave out opted-out people before the reservation (the claim still checks them). When refused, work out the room from `capCents - currentCents` divided by
`COLD_EMAIL_COST_CENTS`. If it is at least 1, shorten `todo`, set `upTo` as for large emails (lines 397-401) and reserve once more. Pause only without room.

### 2. Low: an automation can wait a day too long around midnight
`lib/email.ts:110,217`. `until` is worked out after billing has answered. *Run:* asked at 23:59:58 UTC and refused at 00:00:01, the run waits until the midnight after,
not the one that has just passed. The email is late, not lost.
*Fix:* take the time before the check and work out `until` from it.

### 3. Low: the tests miss four cases
`__tests__/emailCampaign.test.ts`, `__tests__/emailAutomation.test.ts`. *Run:* all 251 tests of the four changed files still pass when
- the campaign gives back to another organisation;
- the automation reserves for another organisation;
- an automation email that was sent is given back because saving its result failed;
- the wait is written without the compare-and-set, so that a paused or cancelled run is RUNNING again.

The code is right in all four. *Fix:* check the organisation in both calls, add "sent, but saving fails" (nothing given back) and "paused during the check" (stays PAUSED).

## Answers
- **Email without a reservation.** None found. Only people in the reserved chunk are claimed and mailed, also when a refused batch is split (*run*). A failed check sends nothing.
- **Given back wrongly.** None found. Sent with saving failed: stays counted, in both workers (*run*). Unknown results and a send cut short by a shutdown stay counted.
  If the claim's commit result is unknown, the reservation is given back; that is right, because nothing is sent after that error (*read*).
- **Two copies.** 130 people, two jobs at once: 130 emails, 130 cents counted (*run*). A process that is killed leaves its reservation counted.
- **Too much given back.** No. Each chunk is given back once, never repeated, in parts of at most 100 cents. After a change of day or month nothing is taken from the new total (*read*).
- **Loops.** With billing down, a campaign uses up the queue's 3 tries (*run*) and the timer then pauses it (*read*). An automation over the daily cap is looked at once a day. With a
  cap of 0, or one always used up by other work, it waits until someone changes the cap or switches it off; that follows from the intended rule.
- **Mailed twice or lost.** The claim is unchanged. A resumed campaign mails only the rest (*run*). Over the monthly cap an automation email is skipped and logged, as intended.
- **The wait.** Right. Paused or cancelled during the check, the run stays so. Switched off while waiting, it is cancelled at the next look and sends nothing (*run*). A blocked
  organisation's waiting runs are paused by the timer (*read*).
- **Tenant scope.** Holds (*read*). The organisation comes from the campaign or run that was read, never from input.

## Checks
All 251 tests of the four files pass and the service typechecks. Seven of eleven deliberate errors were caught; the other four are finding 3. Opt-outs, quota, claims and blocked
organisations are checked as before. No off-limits file, migration, dependency, secret or personal data in the diff. Temporary files were removed.

## Summary for the human
Campaigns and automations now stop at the customer's spend cap, and nothing was found that sends unpaid email, mails someone twice or gives back too much. It can be merged, as both
features are off. Before campaigns are switched on, finding 1 should be fixed: a campaign can be paused although there is still room, and with a cap below one dollar it never sends.
Keep in mind that emails share the cap with calls, at 1 cent each: with the 2,000 cents a day of the example production settings, a larger newsletter needs several days and a resume on each.

## After the review (main session)
1., 2. and 3. Fixed: opt-outs are left out before the reservation, and a chunk is shortened to what the cap has room for. That a larger newsletter needs several days under a small cap, with a manual resume, is added to CAL-226.
