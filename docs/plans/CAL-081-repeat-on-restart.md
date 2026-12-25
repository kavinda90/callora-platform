# CAL-081 — An interruption or a second click never contacts a person twice

needs-approval: yes (likely production migration; decides what a tenant is charged; compliance) · type: bug · owner: architect, then db-migration, backend-dev, frontend-dev, qa, devops · services: campaign, calling, notification, `core` and `io` bundles, `shared/`, frontend

## Spec

**Problem.** A deploy, crash, out-of-memory kill, lost Redis connection or expired job lock makes BullMQ run a job again from the start. The
senders don't record who they are about to contact, so people can be phoned or emailed twice. A second click does the same on some routes.
Facts below are from reading the code. Only the campaign loop shape has been run (CAL-067 plan, decision 4).

- **Locks.** No worker changes the BullMQ defaults: 30 s lock, renewed every 15 s, stalled check every 30 s, one stall allowed. A long job does
  **not** lose its lock just by being long. It does when the process can't renew it (event loop blocked, CPU starved, Redis unreachable). The
  running loop is not told and keeps dialling, while the job can start again in the second slot (`core` runs two) or another process. **So two
  copies can dial at once.** A second stall fails the job and leaves the campaign `RUNNING`, with nobody working on it.
- **Shutdown.** `core` and `io` close only the HTTP server, then exit, whatever the workers are doing (`bundles/core/src/index.ts:105-111`). No
  compose file sets `stop_grace_period`, so Docker allows 10 s.
- **Redis** has no append-only file. After a Redis crash, finished jobs can come back and recent ones can be lost.

| Sender or loop | Recorded, relative to the vendor call | What repeats or goes wrong | Verdict |
|---|---|---|---|
| Campaign calls (`campaignWorker.ts`) | Lead `CALLED` after. Meter before | Rerun, stall or two clicks on start (check then enqueue, `campaigns.ts:301-375`) dial leads again. Cancel then start leaves the old loop running beside the new one | Harmful |
| Same, lead postponed for call window or best time | Status and a new job before | The job is named `campaign-call`, which no worker handles: **postponed calls are never made**. The first job to see a cancel removes the flag, so others would ignore it | Broken |
| `POST /api/campaigns/:id/followups` (`campaigns.ts:468-575`) | Lead status only after the call ends (up to 5 min each) | A failure, restart or second click dials the same leads. CAL-067 makes the failure answer 500, which invites a second click (its security review, finding 2: Medium) | Harmful, live today |
| Outreach tick, call and email steps | Recipient advanced after | Crash repeats the step. A lost answer or later error retries every 5 min (call) or 30 min (email), even if the call or email went out | Harmful |
| Marketing dispatch and batch (`emailCampaignWorker.ts`) | `EmailSend` rows after a batch of 100 | Rerun resends and recharges up to 100. A rerun dispatch queues every batch again. **Resume would send to everyone again** (its job id is rejected today). Suppression is not rechecked at send | Harmful |
| Cold tick and send (`coldSendWorker.ts`) | `ColdSend` row before, `SENT` after, recipient advanced later | 3 attempts, each a new row, a new charge and possibly a new email. A paused or deferred step keeps its job id for up to 7 days, so the tick's re-add is ignored | Harmful; delays steps |
| Email automation tick | Step advanced after send, before a wait is queued | Crash resends a step, or skips a wait | Harmful |
| `callCompleted` job (never queued today) | Lead updated, then email to the tenant | Gemini charged and the tenant emailed again | Wasteful |
| Coaching digest, trial expiry, anomaly notice | After, or not at all | A second notice to a tenant | Harmless |
| Dunning tick | Card retried before the row is updated; email after | A second card attempt, or a lost email | Wasteful; follow-up |
| Usage reporter | Redis watermark after Stripe | A crash or lost Redis can bill usage twice | Harmful; follow-up |
| Tenant webhook delivery | Row after the POST | Same POST with the same `x-callora-delivery` id | Accepted |
| Number provision and rotation | Row after purchase; 5 attempts | Buys another number | Costly; follow-up |
| Cold reply classification | `handled` last | Duplicate task or deal, Gemini charged again | Wasteful; follow-up |
| Cost, margin, cohort, scorecard, warm-up, promotion, noisy-neighbor jobs; cold tick | Database only | Recomputed. A warm-up cap might ramp twice | Harmless |

**User story.** As a tenant, after a deploy, crash or double click my campaign carries on, nobody is contacted twice, and I can see whom the
system is unsure about.

**Decisions**
- **The rule.** One destination (phone number or email address) gets at most one call or email per campaign step, whatever is interrupted. A step
  is one intended contact: a recipient in one campaign run, a due retry or follow-up, or a sequence or automation step.
- **Claim first.** The intent is recorded in Postgres before the vendor request, so that only one caller can win it. Redis and job ids alone are
  not enough.
- **Unknown means don't repeat.** If we can't know whether the vendor accepted (crash, timeout, reset, error after the request left), the
  recipient is marked **unknown** and is not contacted again automatically. A missed call is not legal exposure; a second one is. The one
  exception: the request is repeated with a vendor idempotency guarantee that the architect has confirmed.
- **Definitely not sent is not unknown.** Connection refused, a refusal by our own checks or a clear vendor rejection leaves the recipient to be
  reached later (or skipped or failed, as the reason says). Today a restart of `io` marks every remaining lead `FAILED`.
- **Charging.** One unit per attempt that was accepted or is unknown, none for one that never reached the vendor step. An unknown keeps its unit.
- **Transactional email is different.** Password reset, verification, billing, dunning, trial, anomaly, qualified-lead and coaching mail may
  repeat rather than be lost. Unchanged by this item. Tenant webhooks stay at-least-once. Automation and sequence email count as marketing.
- **What the tenant sees.** A recipient shows "Result unknown: may have been contacted", with the time, and the campaign shows how many. The rest
  of the campaign completes normally. Start, retry and follow-up runs skip them. For a lead, the tenant can re-arm with the existing "schedule
  follow-up" action, which is a deliberate new step. Unknown marketing, cold and automation recipients stay held; there is no resend button.

**Acceptance criteria.** PR 1 is calls and shutdown (1-12); PR 2 is email (13-18). 19-21 apply to both.

*PR 1: calls*
1. Kill the process (`SIGKILL`) during a campaign at each point: before the claim, after it, while the vendor holds the request, after the answer
   and before it is recorded, and between leads. After restart no number has two vendor requests, and every lead not yet claimed is called.
2. A lead whose request reached the fake vendor, with no recorded answer, ends as unknown and counted on the campaign. No later start, retry or
   follow-up run dials it until a user re-arms it.
3. Two concurrent starts, a stalled job picked up while the first copy still runs, cancel followed by start, and two concurrent follow-up
   requests each give one vendor request per number. Two leads with one number in a campaign give one call.
4. A follow-up run that fails part-way (Postgres error, restart, 500 or a lost answer), then is clicked again, dials nobody twice. Each lead leaves
   the due list when claimed, not when its call ends.
5. With the calling service down or refusing connections, no lead ends `FAILED` or unknown for that reason, and all are called once after it
   returns. A timeout or error after the vendor request ends as unknown.
6. A lead postponed for the call window or best time is called once when due, including across a restart. After cancel, no postponed lead of that
   campaign is called.
7. A lead reached after an interruption passes every check a first attempt passes, read at that moment: consent, DNC, call window, quota, trial
   cap. A lead added to DNC, or out of window, while the process was down is not dialled.
8. Intentional repeats still work: a due no-answer retry, a due follow-up, pressing start on new or retry leads, and start after `PAUSED_QUOTA` or
   cancel each give one new call. A lead already called or unknown gets none.
9. After the restarts in 1, a campaign ends `COMPLETED`, `CANCELLED` or `PAUSED_QUOTA`. If it cannot continue (job failed twice as stalled, or
   lost from Redis), within 5 minutes it shows as stopped and can be started again safely. It never stays `RUNNING` with nothing working on it.
10. `VAPI_CALL` usage goes up exactly once per accepted or unknown attempt, across every kill point in 1. Outreach call steps also meet 1-3 and 7
    (except the call window, see Out of scope).

*PR 1: clean shutdown*
11. On `SIGTERM`, every process with BullMQ workers stops taking jobs, finishes the current recipient or marks it unknown, hands the rest back
    without spending the job's stall allowance, and exits 0 within 25 s, also mid-campaign with a vendor that never answers. `core` and `io`
    have `stop_grace_period: 30s` (every compose file that runs a worker).
12. *Manual, compact stack:* `docker compose up -d` during a sandbox campaign. Both containers stop without being killed and every lead is handled
    once. Shutdown is not the protection: 1 passes with it disabled.

*PR 2: email*
13. Criterion 1's kill points during a marketing send, during dispatch and during a batch: no address gets two emails, every unclaimed address is
    sent, and addresses in an unanswered request show as unknown.
14. Pause then resume, two concurrent send clicks, and a repeated or late job send each address once. A new campaign to the same list sends again.
15. Cold and outreach email steps meet 13, including retries: a definitely-unsent step is retried without a second charge; an unknown one is not
    retried and the recipient gets no later step.
16. A cold step deferred (window, pause, no sender capacity) is sent once when the reason clears, without waiting for an old job to expire.
17. A kill at any point in an automation run sends no step twice, skips no wait and leaves no run `RUNNING` with nothing queued.
18. Suppression, quota and spend cap are checked at the time of each send, including after a restart. `EMAIL` usage and the spend-cap
    reservation are taken once per accepted or unknown attempt.

*Both*
19. **Real-process tests in CI.** Each kill case starts the real built process against real Redis and Postgres with a fake vendor that counts
    requests and can hold its answer, kills it, restarts it and checks the counts. They run in CI, are not skipped, and the PR 1 and PR 2 cases
    fail against today's code. The way to point at the fake vendor cannot be used in production.
20. No query or claim crosses organisations: a cross-tenant test shows one org's claim, unknown list and re-arm are invisible to another.
21. Frontend shows the unknown state and count; typecheck and `npm run test:all` pass.

**Existing rows.** Not live, so no backfill. Leads `CALLED` and existing `EmailSend` rows count as done. A `ColdSend` left `QUEUED` is unknown.
Jobs already queued in the old form go through the claim too.

**Schema.** A change is likely (a claim per step with a unique key, and an unknown state for leads and sends). The architect decides. Any
migration must avoid the drift in CAL-017.

**Boundary with CAL-037.** CAL-037 owns job id formats; this item owns once-only. **No sender is switched on before it is protected here.**

| Change | What it switches on | May merge |
|---|---|---|
| CAL-037: `callCompleted:` and webhook `delivery:` ids | Follow-up work and tenant webhooks; dials nobody | Any time |
| CAL-037: marketing `dispatch:` and automation `tick:` ids | Marketing and automation email (the compact stack has SMTP) | After PR 2 |
| CAL-037: `provision:` id | Number purchases | After the number follow-up |
| CAL-069: vendor keys and service URLs in the compact stack | Campaign calls (keys for `core`), Resend sends, outreach calls | Calls after PR 1, email after PR 2 |

CAL-037's row also misses the four-part ids at `emailMarketing.ts:347` (resume) and `emailAutomationWorker.ts:126` (branch); they wait for PR 2
too. CAL-067 changes the workers' error logging: build on top of it.

**Out of scope**
- Cold email sent twice because two campaigns or sequences both contain the person.
- Retry policy itself (`maxRetryAttempts` and retry delay are not applied by the automatic no-answer path).

**Findings: file as follow-ups; this item does not fix them.**

| Finding | Severity |
|---|---|
| Only `campaignWorker` checks call windows. Follow-up and outreach calls don't, and calling-service has no window check (TCPA) | High, legal, before go-live |
| No spend cap on the worker's own calls; only the standalone gateway checks it, once per start request | High, before go-live (rule 4) |
| Usage reporter can bill twice (watermark in Redis, after Stripe) | High, before go-live |
| Cold-email overage uses one Stripe idempotency key per hour, so later sends in the hour are likely not billed | Medium |
| Number provisioning can buy duplicates on retry | Medium, before CAL-037's `provision:` id |
| Scheduled marketing campaigns never send: dispatch skips status `SCHEDULED` (`emailCampaignWorker.ts:88`) | Medium; fix only after PR 2 |
| Dunning card retry and cold reply side effects repeat after a crash | Low |

**Compliance / security notes**
- TCPA and CASL (rule 5): a repeat call or marketing email is the exposure. Recovery never skips a DNC, consent, window or suppression check.
- Rule 4: metering and spend cap as in 10 and 18. Rule 1: claims are scoped to the organisation.
- Claim records hold phone numbers or addresses, so GDPR export and deletion (CAL-070) must cover them. Don't log them.

**Open questions for a human.** One, with a default: an unknown attempt **keeps its usage charge**, because the vendor may well have billed us.
The other choice is to credit it back. Also confirm at approval that a missed contact is preferred to a possible second one.

## Log
- 2026-12-25 product-owner: spec written
