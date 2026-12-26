# CAL-169 with CAL-157 — An email is never sent twice, and an automation never gets stuck

needs-approval: questions 1 to 4 (section 10) · type: reliability, compliance · owner: architect, then backend-dev, frontend-dev, qa, devops · service: notification only · builds on CAL-081 (calls) and D-012 · checked against `76d5f96`

**No migration, no `shared/src` change, no new dependency.** Campaigns, automations and cold email stay off.

## Technical plan

### 0. How this was checked
**Run:** the real workers of notification-service, against Postgres 17, Redis, a fake mail server and a fake Resend, killed with `SIGKILL` at chosen
points and started again. The two switches were forced on in the test only, BullMQ's locks were shortened and the 60-second delays cut. Also run: 12 ways
a mail server can fail, and the parts of the design marked "run" in section 2.
**Read only:** everything marked "read", and the pages.

All of this is off in production: campaigns and automations by `lib/marketingSwitches.ts`, cold and outreach email because no compose file sets
`COLD_EMAIL_SENDING_ENABLED`.

### 1. What happens today

**Marketing campaign** (`workers/emailCampaignWorker.ts`)

| Stop or failure | Result | |
|---|---|---|
| Killed after Resend took a batch, before the `EmailSend` rows | The batch goes out again. 150 people: 200 emails, 300 units charged | run |
| Two dispatches at once (paused requeue plus resume, or a rerun dispatch) | Both queue every batch. 150 people: 300 emails | run |
| Resend answers 500, or the answer is lost, though it sent | Rows `FAILED`, campaign stays `SENDING` for ever. Resume sends to them again: 100 people got two | run |
| Killed halfway through writing the rows | The people without a row are mailed again | read |
| A write of a row fails (`.catch(() => {})`) | The person is mailed again at the next resume | read |
| Redis loses the batches, or a batch job fails three times | `SENDING` for ever, nothing working on it | read |
| Killed between `SENT` and the automation trigger | The trigger is lost | read |
| Scheduled campaign | Never starts: the dispatch skips `SCHEDULED` | read |

**Automation** (`workers/emailAutomationWorker.ts`)

| Stop or failure | Result | |
|---|---|---|
| Killed after the mail server took the email, before `sentStep` | Sent again: 3 emails for a run of 2 | run |
| Killed after the next step is queued | Both jobs do that step: 3 emails for 2 | run |
| `WAIT` of 3 days, killed before the next job is queued | **The email goes out at once, 3 days early** | run |
| Killed twice | Job failed, run `RUNNING` for ever at step 0; it had also sent twice | run |
| One failed write after a send | Run `FAILED`, the rest never goes out | run |
| A check that can never succeed | Put back every minute for ever, no alert (21 times in the run, with the minute shortened) | run |
| Connection cut after the server took the email | Logged `FAILED`, and the run goes on to the next email | run |
| Server refuses for good (550) | Unit charged, and the run goes on to the next email | run |
| `BRANCH` that points back to a send | The validator accepts it. With accepted job ids: sent twice, then stuck. Without the id collision it would send without end | run; last part read |

**Cold sequence** (`coldSequenceTickWorker.ts`, `coldSendWorker.ts`)

| Stop or failure | Result | |
|---|---|---|
| Killed after Resend took it | Sent again: 2 emails, 2 units; the first row stays `QUEUED` | run |
| Resend answers 500, or the answer is lost, though it sent | Three tries: 3 emails, 3 units. Then the failed job keeps its id for ever, and the recipient stays due and takes a place in every tick | run (3 emails); rest read |
| Killed after `SENT`, before the recipient moves on | Same step again | read |
| No answer | `sendResendEmail` has no time limit; the job hangs | read |

**Outreach email step** (`outreachOrchestratorWorker.ts`, `coldSendAdhoc.ts`)

| Stop or failure | Result | |
|---|---|---|
| Killed after Resend took it | The next tick sends it again: 2 emails, 2 units | run |
| Error or lost answer after sending | Again after 5 or 30 minutes, without end, each time charged | read |

**Shutdown.** The workers are closed by `watchWorker`, and there are 20 seconds. But nothing in these four senders looks at `stopping` or `giveUp` (only the
outreach loop does), so a long request ends as a kill. **Already right:** a claim left behind by a dead process becomes `UNKNOWN` after 2 minutes, for emails too
(`expireClaims`, run by `core` every minute).

**Not affected:** password reset, billing and other mail of our own, and the campaign test send. They may repeat rather than be lost (CAL-081).

### 2. Approach
Every email gets one `ContactAttempt` before it is sent, written in the same transaction as its usage unit and its `EmailSend` or `ColdSend` row, with the
functions CAL-081 already has in `shared/src/claims` and `chargeInTx`. One new file holds this for all four kinds, as `callClaim.ts` does for calls. The database
row says what is due; a job only says "look now", so a lost, doubled or late job does no harm. A timer every minute, like `campaign-service/src/workers/sweep.ts`,
finds what got left behind.

**Step keys**

| Kind | Key | `recipientId` |
|---|---|---|
| Marketing | `marketing:<campaignId>:<sha256 of the lower-case address>` | `EmailSend.id` |
| Cold | `cold:<recipientId>:<step order>` | `ColdSend.id` |
| Outreach | `outreach:<sequenceId>:<step order>:<sha256 of the address>` | `ColdSend.id` |
| Automation | `automation:<runId>:<step>` | run id |

`campaignId` on the attempt stays empty: it is for calls only. Never log `destination` or `stepKey`.

**The new file, `services/notification-service/src/lib/emailClaim.ts`**
```ts
type Outcome = { kind: "sent"; vendorId: string } | { kind: "refused"; retry: boolean } | { kind: "unknown" };
/** One transaction: opt-outs, claims, charge, rows. Throws QuotaExceededError, and then nothing is kept. */
claimEmails(organizationId, items: { stepKey; to; recipientId }[], record: (tx, won) => Promise<void>): Promise<{ won; taken; suppressed }>;
/** One transaction, tried 3 times: the state of the attempt and whatever `also` moves on with it. */
settleEmail(attemptId, outcome, also: (tx) => Promise<void>): Promise<void>;
outcomeOf(err): Outcome;   // the tables below
```
- Order inside: read opt-outs (drop those people), claim in address order (so two copies can't deadlock), `chargeInTx` for the number won, `record`.
- **Run:** six copies of one batch of 100 at once gave 100 claims, 100 rows and 100 units in 92 ms; one batch alone takes 26 ms. Over the limit: no claim and no row left.
- If saving the result fails three times, the claim expires to `UNKNOWN`. That person is marked, never mailed again.

**What counts as "not sent"** (D-012: anything else is unknown)

| Answer | Outcome |
|---|---|
| Resend 2xx with an id | sent |
| Resend 400, 422 and other 4xx not named here | refused for good |
| Resend 401, 403, 429; our key can't be read; connection refused, DNS failure or connect timeout | refused, try later |
| Resend 408, 409, 5xx, 2xx without an id, timeout (30 s), cut connection, `giveUp` | **unknown** |
| Mail server answers 5xx to `RCPT TO`, `MAIL FROM` or `DATA` | refused for good |
| Mail server answers 4xx there; `EAUTH`, `EDNS`, `syscall: "connect"` | refused, try later |
| Every other mail server error | **unknown** |

Nodemailer reports a connection lost before and after the message with the same code (`ECONNECTION`, command `CONN`; run), so those can't be told apart. To keep a mail server that is down
from marking people as unknown, call `transporter.verify()` **before** the claim; if it fails, nothing is claimed.

**A refusal before the send.** Quota, blocked or closed organisation, opt-out and the switch are all checked before or inside the claim's transaction, so nothing stays behind. The
spam check for cold email runs after it, because it needs the row's id, and gives the claim back.

### 3. Each sender

**Cold.** All checks as today, in the same order. Before the spend cap is reserved, look at the attempt, so that a repeated job reserves nothing.

| Attempt or result | Recipient |
|---|---|
| won, sent | moves on, only if still `ACTIVE` at that step; `ColdSend` `SENT` and `totalSent` in the same transaction |
| already `ACCEPTED` | moves on |
| already `CLAIMED` | looked at again in 5 minutes |
| `UNKNOWN`, now or before | held: stays `ACTIVE` with no next date, so replies and opt-outs still work. `ColdSend` is `UNKNOWN`. No later step |
| refused for good | held, `ColdSend` `FAILED` |
| refused, try later | row removed, again in 30 minutes, reported |

An out-of-office reply makes a held recipient due again; the claim then holds it again. The queue job gets `attempts: 1` and `removeOnFail: true`: the tick
queues again, the claim protects. The AI opener (paid) stays before the claim and is stored on the recipient, so it isn't paid twice.

**Outreach.** `dispatchAdhocColdSend` returns `sent`, `unknown`, `taken` with the state, or `refused`. The orchestrator treats them as it treats calls: unknown sets
`OutreachRecipientStatus.UNKNOWN` (exists), refused for good sets `STOPPED`, try later waits 30 minutes. The checks that wait 5 minutes today stay.

**Marketing.** One `dispatch` job per run works through the campaign in chunks of 100; there are no `batch` jobs any more. Before each chunk it reads again: status `SENDING`, organisation,
sender domain, and who has left the list. People are skipped if they have an `EmailSend` row, unless their attempt is `RELEASED` and that row wasn't refused in this run.
- Nobody left: `SENT`, by compare-and-set, also when some are `FAILED` or `UNKNOWN`. Only the copy that made the change triggers automations.
- Refused for good: rows `FAILED`, next chunk. Try later: rows removed and the job throws; BullMQ tries it 3 times.
- Paused: the job ends. Nothing requeues itself. Quota used up: `PAUSED` instead of `FAILED`, so it can be resumed (question 3).
- `stopping`: the job is put back with `moveToDelayed`, as in `campaignWorker.ts:79`, so the worker must pass its token.
- Send, schedule and resume are compare-and-sets on the status, so a second click gets 409. If queueing fails: `PAUSED`, 503.
- A schedule stores its time in the job; a job whose time no longer matches the row does nothing. Resuming a campaign whose date is still ahead makes it `SCHEDULED` again; "send now" clears the date.
- The request moves to `lib/resendClient.ts` (`sendResendBatch`), with the key from `getServiceSecret` and a time limit. That also makes the reply-to work (CAL-129), so apply `isReservedReplyAddress`.

**Automations (CAL-157).** The next step and its time are stored on the run, in `context._next = { at, tries }`. Prisma can filter on it (run).
1. A run is created with `at` = now. No job is queued there.
2. The timer queues each `RUNNING` run that is due, as `tick-<run>-<step>`, with `attempts: 1`, `removeOnComplete: true`, `removeOnFail: true`.
3. The job **takes** the run: `at` moves 2 minutes ahead, then 4, 8, 16, 32 and at most 60, and `tries` goes up, only if status, step and `at` are what it read. Eight copies at once: one takes it (run).
4. `WAIT` sets the next step and its date in one write. `BRANCH` sets the step. `SEND_EMAIL` claims, sends, and in **one** transaction settles the claim, writes `EmailLog` and moves the run on. Each resets `tries`.

| Happens | Run |
|---|---|
| Killed anywhere before the claim, any number of times | taken again when `at` has passed |
| Killed after the claim, or the answer is unclear | `UNKNOWN` (status is text): final, no later email, `EmailLog` row `UNKNOWN` |
| Refused for good | `FAILED`, no later email |
| Opt-out or quota | as today: logged, not sent, next step |
| A check fails, the mail server is down, or the job crashes, 12 times in a row (about 7 hours) | `FAILED`, with **one** `reportError` that holds the run id |
| The database itself is down | nothing is counted; it goes on when the database is back |

So the next step is queued from one place only, a wait is never skipped, and a run is never `RUNNING` with nothing to wake it. Sending may start up to a minute later than today.
- `_next` is removed from the context before merge tags and branches are read.
- **Branches may only point forward** (question 2): each step then happens at most once per run, which the key relies on. The validator refuses others; a stored one ends the run as `FAILED` with an alert.
- `sendTenantEmail` has no other caller: it becomes the claimed send. `sendEmail` stays as it is.

**The timer, `workers/emailSweep.ts`**, every 60 seconds, started from `workers/index.ts`; not a BullMQ repeat job, because those vanish with Redis:
1. `expireClaims(120_000)`, as in `core`; both may run it.
2. `EMAIL` attempts of the last 7 days that are `UNKNOWN`: their `EmailSend` or `ColdSend` row goes from `QUEUED` to `UNKNOWN`.
3. Campaigns, switch on: `SENDING` or `SCHEDULED` with no waiting, delayed or active job, and unchanged for a minute: `PAUSED`. **It never starts one.**
4. Automations, switch on: queue due runs (step 2 above).
5. Switch off: section 4.

### 4. Job ids, and what exists at the deploy

| Today (`CAL_169` in `tests/job-ids.test.ts`) | New |
|---|---|
| `emailMarketing.ts` `dispatch:<c>`, twice (send, schedule) | `dispatch-<campaign>-<ms>`; for a schedule, its date in ms |
| `emailMarketing.ts` `dispatch:<c>:resume:<ts>` | `dispatch-<campaign>-<ms>` |
| `emailCampaignWorker.ts` `dispatch:<c>:<ts>` | removed with the 30-second requeue |
| `emailMarketing.ts` `tick:<run>` | removed; the timer queues |
| `emailAutomationWorker.ts` `tick:…`, three times | removed |
| `coldSequenceTickWorker.ts` `cold-send:<r>:<step>` | `cold-send-<recipient>-<step>` |
| new, `emailSweep.ts` | `tick-<run>-<step>` |

All our ids are cuids without `:`. The list ends empty.

| Exists at the deploy | What happens |
|---|---|
| Queued cold job with an old id | Handled by the new code; the claim makes old and new id one email (CAL-037 criterion 12) |
| Failed cold job | Stays, does nothing |
| `ColdSend` `QUEUED`, `FAILED` or sent for the current step, from before claims | May have gone out: recipient held. For outreach, any such row for that sequence and address while it has no `EMAIL` attempt: `UNKNOWN` |
| `EmailSend` row without an attempt, also `FAILED` | Counts as mailed; never mailed again by that campaign |
| Old `dispatch` job (no run time in its data), `batch` job, old `tick` job | Does nothing |
| Campaign `SENDING` or `SCHEDULED` | **While the switch is off, the timer sets it to `PAUSED`**, with an audit row; the date is kept |
| Run `RUNNING` | Set to `PAUSED` the same way. Runs without `_next` are never picked up, whatever their status |
| Automation stored as active | Set to not active, with an audit row |
| Campaign or run `PAUSED` | Nothing. A person must press Resume for a campaign |

This copies `pauseColdWork`: everything is already stopped when a switch is turned on. If someone ever turned a switch on in the same deploy, rule 3 of the timer still pauses old campaigns and
old runs still lack `_next`. Only active automations rely on the reset, so **the reset must have been live before a switch changes**; say so in `marketingSwitches.ts`.

### 5. Schema
**No migration.** `ContactAttempt`, and `UNKNOWN` for `EmailSend`, `ColdSend` and `OutreachRecipient`, came with CAL-081's migration (`20261226000000_contact_attempt`). `EmailAutomationRun.status` is
text and `context` is JSON. Two compromises follow: `ColdRecipient` has no `UNKNOWN`, so the page reads it from the send; and there is no index for due runs, which is fine at today's size.

### 6. Changes by owner
Four PRs, in this order. Each switches nothing on. backend-dev may edit only `services/notification-service/src/**`.

**PR 1: cold and outreach email**
- [ ] backend-dev: `lib/emailClaim.ts`, `workers/emailSweep.ts` (parts 1 and 2; new); `lib/resendClient.ts` (time limit, `giveUp`, outcomes); `workers/coldSendWorker.ts`, `coldSendAdhoc.ts`,
  `outreachOrchestratorWorker.ts`, `coldSequenceTickWorker.ts`, `workers/index.ts`; `lib/queue.ts` (cold queue options); `routes/coldEmailSequences.ts` (`GET /:id/recipients`: time of an unknown send).
- [ ] frontend-dev: `frontend/src/app/(dashboard)/cold-email/sequences/[id]/page.tsx`: "Result unknown: may have been sent", with the time.
- [ ] qa: `tests/integration/repeat-emails.check.mjs`, `tests/fixtures/repeat-emails/preload.cjs`, unit tests, `tests/job-ids.test.ts`. devops: one step in the `restart-safety` job of `.github/workflows/ci.yml`.

**PR 2: reset while off** (small, so that it is live early)
- [ ] backend-dev: `workers/emailSweep.ts` (part 5), `lib/pauseBlockedOrgs.ts` (new action `WORK_PAUSED_EMAIL_OFF`), `lib/marketingSwitches.ts` (comment; also name CAL-128 and CAL-140). qa: tests.

**PR 3: marketing campaigns**
- [ ] backend-dev: `workers/emailCampaignWorker.ts`, `lib/resendClient.ts` (`sendResendBatch`), `routes/emailMarketing.ts` (send, schedule, resume, analytics with the unknown count), `workers/emailSweep.ts` (part 3), `workers/index.ts` (token).
- [ ] frontend-dev: `frontend/src/app/(dashboard)/email-marketing/campaigns/[id]/client.tsx`: filter, label and count for unknown.
- [ ] qa: cases and unit tests.

**PR 4: automations (CAL-157)**
- [ ] backend-dev: `workers/emailAutomationWorker.ts`, `workers/emailSweep.ts` (part 4), `lib/email.ts` (`sendTenantEmail`), `routes/emailMarketing.ts` (`enqueueAutomationRun`; `GET /automations` with the unknown and failed runs of the caller's organisation), `routes/emailMarketing/automationSchema.ts`.
- [ ] frontend-dev: `automations/list.tsx`: how many people have an unknown result, and who; `automations/new/builder.tsx`: only later steps in a branch.
- [ ] qa: cases and unit tests.

PR 1 needs a security review of the claim and the outcome tables; so do 3 and 4. PRs without a migration can be merged under D-010 once the questions they depend on are answered.

### 7. Cross-cutting checks

| Check | Where |
|---|---|
| Tenant scoping | The organisation comes from our own row, never from job data alone. Every new query filters by it, except the timer, which works for all, as `sweep.ts` does |
| Quota | Inside the claim, all or nothing. One unit per accepted or unknown email |
| Spend cap | Cold and outreach: as today, reserved once per attempt in practice; a refusal after it isn't given back (no such function in billing). Campaigns and automations have none: **CAL-128, before the switches** |
| Suppression | In the claim's transaction, for every kind, also after a restart. If it can't be read, nothing is sent |
| `getSecret()` | The campaign key moves off `process.env` (part of CAL-074). SMTP settings stay |
| Unsubscribe link, postal address | Not here: CAL-127, CAL-140 |
| Webhook signatures | Not touched. A bounce of an unknown email can't be matched, so it counts for everyone (D-007) |
| Audit log | Resets and automatic pauses, as `SYSTEM` |
| Export and deletion | `ContactAttempt` is already in both (`orgExport.ts:69`, `orgDeletion.ts:304`) |

### 8. Acceptance criteria
"Killed" is `SIGKILL` of the real built process, then a restart. Criteria 1 to 5 must fail on today's code.
1. For each of the four kinds, killed before the claim, after the claim, while the vendor holds the request, after its answer and after the result is saved: no address gets two emails.
2. Everyone who wasn't claimed when it was killed still gets their email. Everyone who was, without a saved answer, is `UNKNOWN`, isn't mailed again, and keeps their unit.
3. `emailsSent` always equals the units of accepted and unknown attempts, across every case.
4. Two copies at once (two sends, two resumes, a job repeated under an old and a new id) give one email per address.
5. A timeout, a 5xx or a cut connection gives one request and `UNKNOWN`. A 429, a refused connection or a 401 leaves no claim held and no unit, and the email goes out once when that ends.
6. Quota used up, opt-out, blocked or closed organisation, or switched off, each between the job and the send: no request, no unit, no attempt left `CLAIMED`.
7. An automation killed at any point, twice in a row, or with Redis emptied: each email once, a wait never shortened, no run left `RUNNING` without being picked up again.
8. A check that always fails ends the run as `FAILED` after 12 tries, with exactly one report. A check that recovers before that sends once.
9. An unknown or refused email in an automation or sequence is the last one that person gets from it.
10. A campaign always ends as `SENT` or `PAUSED`, also with failed and unknown people, or when its job is lost. Resuming mails only those without a row or with a released claim.
11. With the switches as they are, and old `SENDING`, `SCHEDULED`, `RUNNING` and `PAUSED` rows and active automations: nothing is sent, and within two minutes none of them can start by itself, even if the switch is then turned on.
12. `SIGTERM` in the middle of a campaign: exit within 25 seconds, the rest is sent once after the restart, and the job's stall count stays 0.
13. Another organisation's id in a job, key or request changes and shows nothing.
14. The customer sees unknown results for cold email, campaigns and automations.
15. `CAL_169` is gone from `tests/job-ids.test.ts`, each new id passes `acceptedByBullMQ`. Typecheck and `npm run test:all` pass. No migration.

### 9. Tests (qa)
- **`tests/integration/repeat-emails.check.mjs`**, built like `repeat-calls.check.mjs`: local addresses only, own database per case, never skipped. It starts the built `io` bundle with a fake Resend and a fake
  mail server (a few lines of `node:net`) that count, hold, cut or refuse. The preload sends `api.resend.com` there, shortens locks and the timer, holds the process at named points, and replaces
  `marketingSwitches.js` **for the test only**. Each PR adds its own cases. Record once that they fail on today's code.
- **Cases:** criteria 1 to 12 per kind; a write that fails after the send (trigger in Postgres); Redis emptied during a wait; an opt-out saved while the process is down.
- **Unit:** the outcome table, one test per row, with a real local socket for the mail server; the claim, twice and at once; the validator (branch back, branch to itself through `ifFalse`); merge tags don't show `_next`.
- **Cross-tenant, on real Postgres:** organisation B's job with A's campaign, run or recipient; B's lists of unknown people; a reset of B leaves A alone.
- **Guard:** no file in notification-service calls `sendResendEmail`, `sendResendBatch` or the mail transporter except `emailClaim`'s callers and `sendEmail`.
- Update: `coldSend*.test.ts`, `outreach*.test.ts`, `orgBlocked`, `orgDeletion`, `senderAddress`, `marketingSwitches`, `testSendAndAutomation`, and `tests/_stubs/callora-shared.ts` (claim functions).

### 10. Questions for Kavinda
Nothing in this plan sends an email while the switches are off. Questions 1 and 3 are about what may be sent once they are on.

1. **May an email that certainly didn't go out be tried again later?** For example when Resend is down or refuses for a moment. Today a cold email gives up after three tries, and an outreach email is tried without end. *Recommended: yes, every 30 minutes for cold and outreach.*
2. **May automations only branch forward?** Today a branch can go back to an earlier email, which can send without end. *Recommended: yes.*
3. **When the email allowance runs out during a campaign, may it be paused instead of failed?** The customer can then resume it later, and only the rest is mailed. *Recommended: yes.*
4. **Is an uncertain email also billed as overage to Stripe?** It counts towards the monthly allowance (D-012). *Recommended: no, don't bill extra for an email we can't confirm.* This is also what happens if nothing is added.
5. **Paused automation runs can't be resumed. Build a button?** *Recommended: not now. They stay stopped: an old follow-up email weeks later does more harm than good.* Doesn't hold anything up.

### 11. Risks and rollback
- **Missed people.** A crash while a batch is with Resend marks up to 100 people as unknown. A normal deploy doesn't: there are 12 seconds for the answer. The chunk size is one constant.
- **A slow mail server** makes some emails unknown that were never sent. `verify()` first keeps that small.
- **A bug in the claim stops email.** It fails closed: no claim, no email. Our own mail to customers doesn't use it.
- **Resetting rows changes stored data**, only towards "stopped". Not live, so few or none are expected.
- **Rollback:** revert the PRs in reverse order, with all three switches off. The old code doesn't know claims, so never switch email on after a revert. Leave the attempts in place.
- **Never revert PR 2 alone** once a switch has been turned on.

### 12. Order
PR 1, then 2, then 3, then 4: 2 to 4 share the timer's file, 3 and 4 share the routes file. Frontend and qa work alongside each. Before a switch is turned on: this item, CAL-127, CAL-128, CAL-140, CAL-180 and CAL-181.

### 13. For the product-owner
- CAL-128: add the spend cap for **automations**, and add it, CAL-140, CAL-180 and CAL-181 to the conditions for the switches.
- CAL-129 is done with PR 3. CAL-074: the campaign key is done with PR 3.
- CAL-037's criteria for resuming and scheduling a campaign are met in PR 3; paused automation runs stay as they are (question 5).
- CAL-167 stays needed for outreach recipients marked `UNKNOWN`.
- New, Medium: one bad address makes Resend refuse the whole batch of 100, as today (read; Resend's behaviour not tested).
- New, Low: a bounce of an email marked unknown can't be matched to its customer. Sending the attempt id as a Resend tag would allow it.

## Log
- 2026-12-25 architect: plan written; today's failures run on Postgres, Redis and fake vendors
- 2026-12-25 qa (PR 1): added `tests/integration/repeat-emails.check.mjs` (87 cases, about 53 s; 61 s with every core busy) and its `restart-safety` step. Run on the code before `a27415f` (notification-service `src` from `555791a`; the cold queue's 30 s retry wait cut to 0.2 s): 79 of 87 fail, 16 of them on an email sent twice (request held by Resend, killed after the answer, killed twice, 500, 503, cut connection, a failed save, old and new job id). The other failures are missing claims, `UNKNOWN` or a timeout; the 8 that pass are quota, suspended, closed and switched off
- 2026-12-25 main session (after qa): an outreach recipient on the suppression list becomes `UNSUBSCRIBED`, as in cold email; before, they stayed `ACTIVE` and were looked at every 5 minutes for good. One more case in the check (88)
- 2026-12-26 main session (after the security review): findings 1, 2, 4 and 5 fixed, 3 in part; see `docs/reviews/CAL-169-1-security.md`. The crash check has 97 cases
- 2026-12-26 main session (after the re-review): its four points fixed. The crash check has 99 cases
- 2026-12-26 main session (PR 2): `lib/marketingReset.ts`, run by the timer: while a switch is off, `SENDING` and `SCHEDULED` campaigns and `RUNNING` runs become `PAUSED` and active automations not active, with audit rows. One more case in the crash check (100)
- 2026-12-26 main session (after the review of PR 2): its three findings fixed
- 2026-12-26 backend-dev (PR 3): campaigns are claimed per chunk in one `dispatch` job per run, send/schedule/pause/resume are compare-and-sets, the timer pauses a campaign without a job, and the `resend` package is gone. Beyond the plan: a try-later refusal after another copy finished sets the campaign back to `PAUSED`; deleted lists are not mailed. Kill and restart cases for campaigns are still to be written (the check has 100 cases and passes)
- 2026-12-26 qa (PR 3): 55 campaign cases added to the crash check (155 in all, about 92 s here). One is a known failure: a chunk refused with "try later" while a newer run (after pause and resume) is still sending is never mailed if that run finishes before the retry, and the campaign ends `SENT`. On 84c82b3 send, schedule and resume answer 500 ("Custom Id cannot contain :"), so no campaign could be queued and 54 of the 55 cases fail; with only those job ids changed in a scratch copy, 53 of 55 still fail, several on people emailed twice
- 2026-12-26 main session (PR 3, after qa): a run that skipped someone because another run had their email under way is put back for 30 s and looks again before it sets `SENT`. Before, a refusal at that moment left those people out for good. qa's known failure is an ordinary case now (155 pass)
- 2026-12-26 security-reviewer, main session (PR 3): PASS WITH NOTES; five of six findings fixed, the third filed (CAL-192). Kavinda answered questions 1 to 4 as recommended (D-016)
- 2026-12-26 backend-dev (PR 4): a run keeps its next step in `context._next`, the timer queues due runs, the email is claimed, settled, logged and moved on in one transaction, branches only go forward, and `GET /automations` lists unknown and failed runs. Beyond the plan: at 12 spent tries an attempt that may have gone out still ends as `UNKNOWN`; a missing `SMTP_HOST` now counts as a failed try. Kill and restart cases for automations are still to be written; `tests/blocked-org-guard.test.ts` needs `claimEmails` for `lib/email.ts`
- 2026-12-26 qa (PR 4): 49 automation cases added to the crash check (204 in all; about 99 s at 7 at once, 129 s at 4), and unit tests for the shutdown cut, a change or another claim between the check and the claim, and a run taken by another copy. One known failure: steps added in front of a waiting run by `PATCH /automations/:id` make it send an email a second time (steps are told apart by their place)
- 2026-12-26 main session (PR 4, after qa): the steps of an automation can't be changed while a run is under way (409), which closes qa's known failure. A send that starts after the last moment of a shutdown isn't handed to the mail server. The page speaks of emails, not people: a person can have more than one run. Open for Kavinda: whether switching an automation off also stops the people already in it
