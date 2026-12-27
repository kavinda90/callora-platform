# CAL-192 security review: one shared limit for requests to Resend

Branch `cal-192-resend-rate`, commit ec7765e against `origin/main`. Reviewer: security-reviewer, 2026-12-27.
No separate plan: the backlog row and the commit describe it.

**Verdict:** PASS WITH NOTES. Nobody is emailed twice in any case tried. Findings 1 and 2 can leave people out, so fix them before campaigns are switched
on (they are off now).

*Run* means the real code with a fake database, queue and Resend. *Read* means by reading only. No real Postgres, Redis or Resend was used.

## Findings

### 1. Medium: a campaign can be marked SENT while people early in the list were never asked
`services/notification-service/src/workers/emailCampaignWorker.ts:127,182`. *Run:* a job that was put back keeps its place. If the campaign is paused,
someone is added whose address sorts before that place, and it is resumed before the old job wakes (1 or 30 seconds), two jobs serve it. When the old one
finishes first it marks the campaign SENT, the new one then stops, and the added person is never mailed and nothing says so. Without a pause, a person
added between two turns is missed too (*run*). On `main` a job that was put back started from the beginning, so it found them.
*Fix:* at the end of the list, if this turn began from `next`, put the job back without `next` for one more look from the beginning, as `underWay`
already does. People already mailed are skipped, so it costs only reads.

### 2. Medium: "busy" between failed batches switches off the stop after two failures
`emailCampaignWorker.ts:132,160`. *Run:* with a 500 and a "busy" in turns, all 1,000 people became UNKNOWN, which is never mailed again, nobody was known
to be sent, and the campaign ended as SENT without a pause. The count of failed batches is lost at each put-back. On `main` such a job ended after three tries (*read*).
*Fix:* keep `failed` in `next` too, and start from it.

### 3. Low: a moment of "busy" stops cold and outreach email for everyone for a minute, with a misleading log line
`services/notification-service/src/lib/resendPause.ts:34`. *Run:* `ResendNotSentError` with `busy` starts the one-minute pause, logged as "no key, or not
reachable". Cold emails that come up in that minute move 30 minutes (*read*). Nobody is lost.
*Fix:* return early in `noteResendFailure` when `busy` is true; `resendRate.ts` already holds everyone for as long as Resend asked.

### 4. Low: refusals other than "busy" use up a large campaign's tries sooner
`emailCampaignWorker.ts:131,164`. *Run:* `sentAny` starts again with each turn, so three refusals that each fall on the first batch of a turn ended a job
of 4,000 people at 2,000. The timer then pauses the campaign, and a resume goes on, so nobody is lost.
*Fix:* none needed now; a line in the backlog is enough.

### 5. Low: if the server's clock is set back, all email waits until it catches up
`services/notification-service/src/lib/resendRate.ts:30`. *Run:* after a step back of an hour, every turn is refused. A restart ends it.
*Fix:* use `performance.now()` for the turns and the deadline.

## Answers

1. **Twice or left out.** Twice: no path found; the claim decides, not the place in the list. *Run:* either `updateData` or `moveToDelayed` failing (1,050
   people, each once), addresses stored with different capitals across a handover (each once), and the branch's test of two copies. *Read:* a stalled job's
   second copy starts from the last saved place, and sees the first copy's open claims as under way, so it looks again from the beginning. Busy and "later"
   batches are not counted as done. Left out: findings 1 and 2.
2. **Is a 429 certain, and is the time enough?** Certain by Resend's documented meaning only (*read*); a real batch wasn't tested. Only a 429 named
   `rate_limit_exceeded` is repeated. *Time (run):* no try starts later than 15 seconds after the first, except for the key lookup, so it is at most 45 seconds plus
   one lookup. Slow refusals ended after 21 to 30 seconds, and after 40 with a key lookup of 10 seconds. The lookup has no limit of its own here (*read*).
   If 120 seconds were ever passed, the claim becomes UNKNOWN and can't be released, so the person is left out, not mailed twice.
3. **The queue.** *Run:* 20 waiting requests held for 3 seconds in the middle all got a turn, at least 125 ms apart, and every listener was removed. The
   deadline ends every loop. A shutdown's `giveUp` ends the wait; `stopping` doesn't, which is right, because the claim is made by then. The header is
   limited to 60 seconds, comes only from Resend, and an unreadable one counts as 1 second. One customer has at most the workers' few places at a time.
4. **Pause and spending cap.** The pause: finding 3. The reservation of a "busy" cold or outreach email goes back once, like any certain refusal (*read*).
   Campaigns don't use that reservation; their units came back in 100 rounds of "busy" (*run*).
5. **For ever, or wrongly paused.** While Resend always says "busy", a campaign is put back every 30 seconds without end (*run*, 100 rounds, no units or rows left
   behind). Each round is reported as an error and the user can pause it, so this is acceptable. `pauseCampaignsWithoutJob` reads delayed, waiting and active jobs, and
   `servesCampaign` ignores `next`, so a job between turns still counts (*read*).

## Checks
Typecheck clean and 2,294 tests pass for notification-service. The place kept in the job is one address; it is not logged, and it goes when the job ends
(`removeOnComplete`, `removeOnFail`). No off-limits file, migration, dependency or secret in the diff. Opt-out, sender-domain and blocked-organisation checks still
run for every batch. Temporary probes were removed.

## Summary for the human
The change keeps to Resend's limit, and no way was found to email someone twice. It can be merged while campaigns are off. Two cases can leave people out
of a campaign without anyone being told: adding people around a pause, and Resend failing and being busy in turns. Both have small fixes, which belong in this branch or
at the latest before campaigns are switched on. The other three points are minor.

## After the review (main session)
1. Fixed: a run that went on from a saved place looks once more from the beginning before it ends.
2. Fixed: the count of failed batches is kept with the place.
3. Fixed: "busy" pauses nobody.
4. Fixed: the first refusal after a good turn uses no try.
5. Fixed: turns are measured with a clock that never goes back.
