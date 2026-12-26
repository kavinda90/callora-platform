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

## Re-review

`git diff 1fb2413..5120665` · security-reviewer · 2026-12-26

**Verdict:** PASS WITH NOTES. It can be merged while `EMAIL_CAMPAIGNS_ENABLED` is false. **A and B below must be fixed before the switch goes on.** I found no way to mail anyone twice or to skip anyone who is owed an email in a finished campaign.

| Finding | State |
|---|---|
| 1, memory | Closed for bodies and merge tags. Still open through very long contact fields: A |
| 2, outage | Closed as described; at most 200 people are lost each time. But see B |
| 3, turns between customers | Filed (CAL-192) |
| 4, tries | Closed for single refusals. See C |
| 5, subject | Closed for campaigns |
| 6, tests | Closed: the tests are there and pass. I didn't break the code again |

### New findings

**A. Medium, before the switch goes on: very long contact fields can still crash `io`.** `emailCampaignWorker.ts:239` (the look-up of contacts), `lib/mergeTags.ts` (`buildMergeContext`)

The fields are cut at 500 characters only after 100 whole contacts are in memory. `crm-service` accepts any length up to its 5 MB request limit (`routes/contacts.ts:55`).

- *Run*, 384 MB heap, a body of just `{{company}}`: 100 contacts with 4 MB names killed `io`. So did four campaigns at once with 1 MB names. One campaign with 1 MB names went through.
- It takes a customer who does it on purpose, or a very bad import. **Fix:** read only the first 500 characters in the database (`LEFT(...)` with tagged `$queryRaw`), or limit these fields in crm-service and shorten the stored ones.

**B. Medium, before the switch goes on: two batches that are always refused block everyone after them for good.** `emailCampaignWorker.ts:155-170`

A resume first asks again for the people who were refused, in the same order. Two such batches pause the campaign again before it reaches anyone new. Only requests that succeed reset the count, and batches that are already mailed make no request.

- *Run:* 500 people, one bad address in each of the first two batches. Paused with nobody mailed. Three resumes: still nobody, two more requests each time.
- *Run:* 600 people, bad addresses in batches 1 and 3, paused once by the customer. Three resumes: always stopped at 200 mailed. The 200 people in batches 5 and 6 were never reached, although nothing is wrong with them. Without the pause it would have ended `SENT`.
- Acceptable while the switch is off. It makes CAL-190 a condition for the switch, if Resend refuses a whole batch for one address. **Fix:** split a batch refused with 400 or 422 to find the bad address, and mail new people before those refused earlier.

**C. Low: tries are still never given back.** `emailCampaignWorker.ts:155-160`

Putting the job back uses no try, but it doesn't reset the ones used. *Run:* 1,000 people, two 429s in a row after each good batch: the job gave up at 300, and the timer would pause it. Harmless, a resume goes on. Belongs to CAL-192.

### The five questions

1. **`upTo`:** correct. The next look starts at an address of the present chunk, so it always moves on, and everything before it is done or needs nothing. *Run:* 40 random campaigns with three lists, the same people in different letter case, accents and punctuation, opt-outs, 429s and four body sizes: everybody owed got one email, opted-out people none, all ended `SENT`.
2. **Putting back:** it can't go on for ever, because each time at least one new person was mailed. *Run:* a 429 that lasts after one good batch: 5 requests in all, then the job gave up and the timer paused the campaign with nothing held or charged.
3. **Two failed batches:** see B. A campaign of up to 100 people has only one batch, so in an outage it still ends `SENT` with everyone unknown (run).
4. **Memory**, 384 MB heap, all run:

| Case | Result | Peak memory of the process |
|---|---|---|
| One, 500,000 characters | sent, 8 at a time | 217 MB |
| Four of those at once | sent | 240 MB |
| Four at once, 500,000 Chinese characters | sent | 363 MB |
| Four at once, 500,000 control characters (made to be bad) | sent | 543 MB |
| Four at once, merge tags with long names, just under 1,000,000 | sent, 4 at a time | 291 MB |
| Merge tags above 1,000,000 | paused, nothing claimed | too fast to measure |
| Four old campaigns stored with 5 MB | paused, nothing claimed | 406 MB |

   The control-character case is above the 512 MB some containers have. Counting bytes of the finished JSON instead of characters would close that.
5. **Others that use `mergeTags.ts`:** cold email calls only `renderMergeTags` with the old defaults, so nothing changes. Automations now get name, phone and address cut at 500 characters; missing fields still give an empty text. The test send changes only its subject, which is now plain text like the real one. A subject that is only a merge tag is empty for people without that field, as before; keep it in mind for CAL-190.

### What was run and what was not

**Run:** the crash check (155 of 155, 101 s), `npm run test:all`, `tsc` for notification-service, and the cases above. **Only read:** the CI change (time limit 5 to 9 minutes, `deploy.yml` untouched), cold email, automations and the test send. **Not checked:** the real Resend, so also whether one bad address really refuses a batch; memory on Linux in the real container (measured on macOS).

**Summary for the human:** the fixes work, and nobody is mailed twice or left out by the new way of splitting large emails. Two things remain for before campaigns are switched on: contacts with extremely long names can still crash the shared process, and if Resend refuses a batch because of one bad address, a campaign can get stuck for good.

## After the re-review (main session)

A and B are conditions for the switch, filed in CAL-190. C and the size in JSON bytes are in CAL-192. Campaigns stay off, so none of them blocks the merge.
