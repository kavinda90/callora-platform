# CAL-190 security review: one bad address no longer costs a batch its email

Branch `cal-190-bad-address`, commit 4edcdde against `origin/main`. Reviewer: security-reviewer, 2026-12-27.
No separate plan: the backlog row and the commit describe it.

**Verdict:** PASS WITH NOTES. No way was found to email someone twice. Findings 1 to 3 should be fixed before campaigns are switched on (they are off now).

*Run* means the real code with a fake database, queue and Resend. *Read* means by reading only. No real Postgres, Redis or Resend was used.

## Findings

### 1. Medium: a split batch can outlast its claims, and then people who were certainly not mailed are never asked again
`services/notification-service/src/workers/emailCampaignWorker.ts:240,253`. *Run:* `SPLIT_MS` only stops further splitting. Parts already waiting are still
sent, each up to 45 seconds. With seven refusals of 4 seconds and then answers of 20 seconds, the last request began 148 seconds after the claim. The timer had
made the claims UNKNOWN by then; an UNKNOWN claim can't be released, so 25 people whose last part got a certain "not now" stayed UNKNOWN. Nobody is mailed
twice, because an accepted email still settles an UNKNOWN claim. Opt-outs and a pause are also not looked at again in that time (*read*).
*Fix:* before each part after the first, stop once about 60 seconds have passed since the start, and give the remaining parts `{ kind: "refused", retry: true }`,
as after a refused key. 60 + 45 stays below 120.

### 2. Medium: a shutdown during a refusal costs the whole part its email in this run
`emailCampaignWorker.ts:254,260`. *Run:* 100 people, one bad address, shutdown during the first request: all 100 became FAILED, and after the restart the campaign
ended as SENT with one request made and nobody mailed. They are asked again only if someone starts another run. The rows do say FAILED.
*Fix:* when `stopping.aborted` is the only reason not to split, record the part as `retry: true` instead of refused for good, so that the job asks again after the
restart. Parts still waiting can be handed back the same way, which also shortens the shutdown.

### 3. Medium: one turn can now make 610 requests instead of 10
`emailCampaignWorker.ts:54,56,192`. *Run:* 1,000 people with many refused addresses in every batch: 610 requests before the campaign gave up its turn.
`TURN_CHUNKS` still counts batches, and one accepted part sets `failed` back to 0, so nothing stops such a campaign. The shared limit is 8 requests a second and
is kept, so other customers' email isn't refused, but it waits longer, and one of the four campaign places is held for minutes.
*Fix:* let `sendParts` return how many requests it made, add that to `requests`, and end the turn at a limit such as 60, also after a batch that failed.
A lower `MAX_PARTS` (about 30) still finds two or three bad addresses in a batch.

### 4. Low: the raw query no longer leaves out soft-deleted contacts
`emailCampaignWorker.ts:330-333`. *Run:* the query has no `deletedAt` condition. The old `findMany` got one from the shared client
(`shared/src/prisma/index.ts`, read); raw SQL doesn't. A soft-deleted contact's name, phone and address could be put into an email, or replace those of a live
contact with the same address. *Read:* today only the deletion of an organisation soft-deletes contacts, and its campaigns are stopped, so nothing leaks now.
*Fix:* add `AND "deletedAt" IS NULL`.

### 5. Low: a campaign can be paused as "two batches in a row not sent" although emails went out in between
`emailCampaignWorker.ts:176,184`. *Run:* a failed batch, then one of which 50 were sent and the rest were "busy", then a refusal of that rest: paused. `failed` is
only set back for the result `sent`. A resume goes on, so nobody is lost.
*Fix:* `if (chunk.sent) { sentAny = true; failed = 0; }`.

### 6. Low: the send guard is a little weaker than before
`services/notification-service/src/__tests__/sendGuard.test.ts:43`. *Run:* the count now looks for `await <sender>(`, so a second call without `await` is no longer
counted, also for the two cold senders. The new test that only `sendParts` asks Resend is good.
*Fix:* count `\b<sender>\(` again. The declaration `sendParts<K ...>(` doesn't match that, so the count stays 1.

## Answers

1. **`sendParts`.** Only a certain refusal is split, and a part leaves the list before it is asked, so no part is sent twice. Everyone gets a result: sent, refused,
   unknown, or "wait" for the parts left after an unknown, busy or refused-key answer (*run* for 500, 401 and busy). Time, shutdown and load: findings 1 to 3. A
   campaign refused for everybody makes 30 requests and is paused (*run*). Units of refused people are given back.
2. **`owed` and `again`.** No endless loop found beyond the known one while Resend stays busy. *Run:* the first batch of the second pass put back three times
   (the place is then lost, the run starts from the beginning, and all 300 people got one email); someone who opted out after a refusal (not mailed, and the run
   ends). *Read:* nobody is asked twice in one run, because a refusal in this run is newer than its start; two copies are kept apart by the claim. One limit
   remains: if the first 200 refused earlier are refused again, the run pauses there each time, so good addresses behind them wait until the bad ones are removed.
   They stay visible as FAILED.
3. **The raw query.** Both values are parameters, the organisation comes from the campaign's own row, and `= ANY` matches the address exactly, as `in` did.
   500 characters are more than the merge tags keep, so the text is the same. Soft deletion: finding 4.
4. **Subjects.** Control characters and line breaks become one space, so no header can be added. An empty subject is as possible as before. The spam check and the
   stored row now see the text that is really sent, which is more exact, and the comparison with a reply's subject works on that same text (*read*). Older rows
   match the emails they belong to. No place was found that puts the stored subject into HTML without escaping it in this service.
5. **The guard.** Finding 6.

## Checks
Typecheck clean and 2,304 tests pass for notification-service. No off-limits file, migration, dependency or secret in the diff. Only Resend's status is stored, never its
text. Opt-out, sender-domain and blocked-organisation checks still run for every batch. The Postgres check in `tests/integration` was not run here. Temporary
probes were removed.

## Summary for the human
The change does what it promises: one bad address now costs one person their email, not a hundred, and no way was found to email someone twice. It can be merged
while campaigns are off. Three things should be fixed first or at the latest before campaigns are switched on: a slow split can outlast its claims, a restart at
the wrong moment marks a whole batch as failed, and a list with many bad addresses can take far more than its share of requests. The fixes are small. The other
three points are minor, and two of them are one-line changes.

## After the review (main session)
1. Fixed: no part is asked after 30 seconds; the rest is given back and tried again.
2. Fixed: a shutdown gives the parts back, and the job uses no try.
3. Fixed: a turn also ends at 60 requests, and a batch is split into 30 parts at most.
4. Fixed. 5. Fixed: any email that goes out resets the count.
6. Fixed: every call counts again.
