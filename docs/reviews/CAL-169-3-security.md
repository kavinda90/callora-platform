# CAL-169 PR 3 — security review

Branch `cal-169c-campaigns`, `git diff 84c82b3..1fb2413` (two commits). Reviewer: security-reviewer · 2026-12-26
Plan: `docs/plans/CAL-169-email-claims.md`, sections 3 ("Marketing"), 4 and 8

**Verdict:** PASS WITH NOTES

I found no way to mail a person twice, and none to start another chunk after an opt-out, pause, deletion or suspension. The rule that waits for another run's emails works. The PR can be merged because `EMAIL_CAMPAIGNS_ENABLED` is false. **Findings 1 and 2 must be fixed before the switch goes on.** No off-limits file and no migration is touched, and no dependency is added.

"Run" means I ran it: the built `io` bundle in a scratch copy, on Postgres 17 and Redis, with a fake Resend and campaigns switched on. "Read" means I only read the code.

## Findings

### High (before the switch goes on)

**1. Older, still there: one customer's campaign can crash `io`, and with it calls and billing for everyone.** `services/notification-service/src/workers/emailCampaignWorker.ts:215, 297`, `lib/resendClient.ts` (`sendResendBatch`), `routes/emailMarketing.ts:77`

A chunk builds 100 complete emails in memory and then one JSON text of them. `htmlBody` has no limit except the 5 MB request limit. Merge tags make it larger: `{{company}}` is 11 characters and can become any length, because a contact's `businessName` has no limit either. `io` runs with a 384 MB heap (`bundles/io/Dockerfile:57`).

**Failure case** (all run, with that heap size):

| Campaign | Result |
|---|---|
| 100 people, body of 1 MB or 2.5 MB | sent |
| 100 people, body of 5 MB | `io` dies, out of memory |
| 100 people, a body of 200 KB made of merge tags, 200-character company names | `io` dies |
| Four campaigns at once, 1.5 MB each (for example with embedded pictures) | `io` dies |

After the restart the same job starts again and kills `io` a second time, now on the next 100 people. Then BullMQ gives the job up. 200 people were charged and will end as unknown although nothing was sent. The customer can resume and do it again.

**Fix:** limit `htmlBody` when it is saved and again in the worker (for example 500 KB). Limit the length of merge values. Add up the size while a chunk is built, before the claim, and send fewer people when it passes a few MB. Pause the campaign if a single email is too large.

### Medium (before the switch goes on)

**2. New: when Resend is down, a campaign runs through its whole list, and nobody on it can ever be mailed.** `emailCampaignWorker.ts:293-351`

A 5xx or a timeout rightly makes a chunk unknown. But the job then goes on with the next chunk, and the next.

- *Run:* 1,000 people and a Resend that answers 503. In under 2 seconds: 10 requests, 1,000 people `UNKNOWN`, 1,000 units charged, and the campaign `SENT`. Resume and send both answer 409.
- *Run:* the same with a 422 for every batch, for example because of a sender name Resend doesn't accept: 1,000 people `FAILED`, no units, `SENT`, and it can't be resumed. This is wider than CAL-190, which is about one bad address.

**Fix:** set the campaign to `PAUSED` when a whole batch ends unknown, or after two in a row. Do the same for a whole batch refused for good. At most 100 or 200 people are then lost, and resuming mails the others.

### Low

**3. Older, kept: four large campaigns make all other customers wait.** `workers/index.ts` (`concurrency: 4`), `emailCampaignWorker.ts:119`

A job keeps its place until its whole list is done. Before, each batch was a job of its own, so customers took turns.

- *Run:* four campaigns were waiting for Resend. A fifth customer's campaign with one person hadn't started after 5 seconds.
- *Run:* 40,000 people took about 40 s with a Resend that answers at once. With real answers it is minutes, and with timeouts 30 s a chunk.

**Fix:** after a number of chunks, put the job back with `putBack`, so that others get a turn. The next start skips who was mailed (40,000 people: under 3 s, run).

**4. New: the three tries are for the whole campaign, not for each chunk.** `emailCampaignWorker.ts:350`

*Run:* 1,000 people, and three single 429s far apart, with successful chunks between them. The job gave up after 700 people, and the timer paused the campaign. This makes the missing pacing worse than a delay: a large campaign needs a person to resume it, perhaps many times. **Fix:** with the pacing, count tries only since the last chunk that worked, or put the job back instead of throwing.

**5. Older: line breaks from a contact reach the subject.** `emailCampaignWorker.ts:223`, `lib/mergeTags.ts`

*Run:* the company name `Jane\r\nBcc: x@y.test <b>&` gave the subject `Hi Jane\r\nBcc: x@y.test &lt;b&gt;&amp;` in the request. It goes as JSON, so it isn't a header by itself. What Resend does with it I couldn't test. If it refuses line breaks, one contact makes 100 people `FAILED`. Customers also see `&amp;` in subjects. HTML in the body is escaped correctly. **Fix:** for subjects, replace control characters with a space and don't escape HTML. Together with CAL-190.

**6. New: important conditions have no test.** I removed each of these, and neither the unit tests nor the 17 crash-check cases on schedules, pausing, two at once, the timer and other organisations noticed:

- `organizationId` in the look-up of contacts (`emailCampaignWorker.ts:205`). Without it, another customer's contact data could be put into an email. This one matters most.
- `scheduledAt` and `deletedAt` in `changeCampaign` (`routes/emailMarketing.ts`)
- `status` in the change to `PAUSED` when queueing fails (`queueDispatch`)

**Fix:** one test each. For the first: two organisations with a contact at the same address.

### Notes, no change needed

- **Editing is not a compare-and-set.** `PATCH` reads the status and then writes without a condition, so an edit in the same moment as "send" could change the text or the lists of a running campaign. I tried 30 times and didn't hit it. It can't mail anyone twice. Adding the status to the `where` would close it; the same goes for `DELETE`.
- **Other routes in `emailMarketing.ts`** still answer `err.message` with a 500 (older). Send, schedule, pause and resume no longer do.
- **A `QUEUED` row without a claim** would make a campaign look again every 30 s for ever. No code I found creates one.
- **Turning the switch on:** an old process with the switch off takes a job and does nothing, and its timer pauses the campaign. So a campaign started during that deploy may be paused. Nobody is mailed twice.
- **People added to a list** during a run, at an address the run has already passed, aren't mailed by it.

## The questions

1. **Twice, or after a stop:** no. Status, organisation, sender domain and lists are read before each chunk. Status, lists, opt-outs and a blocked organisation are checked again with the claim. What remains is a batch already on its way. *Run:* the crash check, and 80 random runs of my own with two processes, pauses, resumes, late answers in any order and 107 refusals for now: 250 people each, one email each.
2. **`underWay`:** correct in all of those runs; nobody was left out and none hung. It ends when the claim is settled, or when the timer marks it unknown after two minutes. If the older run's batch is refused, the row is gone and the next look mails those people. Looking again costs little.
3. **Routes:** two clicks give one 200 and one 409. *Run:* Redis stopped for longer than 5 s gave 503 and `PAUSED`; the job arrived later and did nothing, also for a campaign with a date ahead, and a resume then sent once. Deleted campaigns and other organisations' ids give 404. No vendor or database text in the answers of these four routes.
4. **Timer:** it pauses only a campaign unchanged for a minute, with no waiting, delayed or active job, and checks "unchanged" again when it writes. If the queue can't be read, it pauses nothing. The queue holds one small job for each run, so it reads little.
5. **Units:** equal to accepted plus unknown in every case. For large campaigns see findings 1 to 4.
6. **Content:** finding 5. Our own reply domain is left out as reply-to. The sender is checked for each chunk.
7. **`sendResendBatch`:** a list of another length, no list, or a missing id makes those people unknown, never sent or refused. Logs hold the campaign's id, a count and the status.
8. **`package-lock.json`:** consistent. Compared by script: seven packages removed (`resend`, `svix`, `standardwebhooks`, `@stablelib/base64`, `fast-sha256`, `postal-mime`, `uuid`), one line changed, nothing added. `npm ci --dry-run` accepts it. When npm writes the file anew it only adds 11 `"peer": true` lines, and it does the same on 84c82b3. Nothing imports the removed packages; webhook signatures are checked by our own code.

## What was run and what was only read

**Run:** the crash check (155 of 155, 95 s); `npm run test:all` (passes); `tsc` for notification-service; the cases above; 21 breaks of the code. The unit tests noticed 15. Of the other six, the crash check noticed one (the date not cleared by "send now"), three are in finding 6, and two are the timer's double check of "unchanged", where one covers for the other.

**Only read:** the frontend page, the switch-on deploy with an old process, `PATCH` and `DELETE`.

**Not checked:** the real Resend (its batch answers, size limits, line breaks in subjects, a bad address in a batch); the frontend's type check, since this worktree has no `node_modules` for it; lists above 40,000 people; memory in the real container.

## Summary for the human

Marketing campaigns now send each person one email at most, also when the server is killed, a campaign is paused and resumed, or two processes work at once. I tried hard to break this and couldn't. The change can be merged, because campaigns stay switched off. Before they are switched on, two things have to be fixed. A campaign with a very large text can crash the process that also handles calls and billing for all customers. And if Resend has an outage, a campaign uses up its whole list: everyone is charged for, nobody can be mailed again, and it says "sent". The other points are smaller.

## After the review (main session)

- **1, fixed:** bodies are limited to 500,000 characters when saved. The worker refuses to build an email above 1,000,000 (the campaign is paused), cuts contact fields at 500, and sends fewer than 100 at once when a batch passes 4,000,000.
- **2, fixed:** two whole batches in a row of which nothing is known to be sent pause the campaign. A resume mails the rest, and those who were refused.
- **3, filed** as part of CAL-192.
- **4, fixed:** after a chunk that worked, "try later" puts the job back, so only tries that send nothing count. The waiting time Resend asks for is in CAL-192.
- **5, fixed** for campaigns: the subject is one line of plain text. Cold email and automations: noted on CAL-190.
- **6, fixed:** a test for each.
- `PATCH` and `DELETE` without a condition: noted on CAL-191.
- One CI run failed because a case waited only 4 seconds for the app to reach a lock on a slow machine; it now waits as long as the others. The CI step may take 9 minutes instead of 5 (it took 4.5).
