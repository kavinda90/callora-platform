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

## Technical plan

### Approach
One new table, `ContactAttempt`, holds one row per intended contact. calling-service writes it in the same Postgres transaction that takes the usage
unit and moves the lead out of its waiting status, then asks Vapi, then records the answer. All campaign, follow-up and outreach calls already go
through calling-service, so one claim protects them all. The campaign worker keeps its loop and becomes safe to run again at any time. A sweep
every minute turns abandoned claims into unknown and dead campaigns into `STOPPED`. Shutdown lives in `shared` and starts itself for any process
that has a BullMQ worker.

I built this as a prototype on the installed versions (Prisma 5.22.0, BullMQ 5.76.4, axios 1.15.2) with real Postgres 17 and Redis: a worker
process, a calling process and a fake vendor. **All 18 scenarios passed** (nine `SIGKILL` points, vendor 400, 500, cut connection and down, `SIGTERM`
with a hung vendor, double start, cancel then start, a frozen copy that wakes up, Redis emptied). No number had two requests, and usage matched
accepted plus unknown each time.

**Today's code fails, on the real built `core` and `io`:** stopping `core` after three calls, by `SIGKILL` or by `SIGTERM`, gave 8 vendor requests for
5 leads. Three people were called twice and 8 units were charged.

**Sign-off (CLAUDE.md §6): I approve these changes in `shared/src`:** `claims/index.ts` and `shutdown.ts` (new), `quota/index.ts`,
`observability/{wire,sentry,index}.ts`, `index.ts`. Every service and bundle image is rebuilt. No new dependency.

### Decisions
**1. The claim.** Existing columns are not enough: a lead's status can't show when a request was lost, carry the charge, or match a late webhook.

| State | Meaning | Next |
|---|---|---|
| `CLAIMED` | About to ask, or waiting for the vendor. The unit is taken | any of the others |
| `ACCEPTED` | The vendor gave a call id | final |
| `UNKNOWN` | Maybe accepted. Held | `ACCEPTED`, by webhook only |
| `RELEASED` | Definitely not sent. The unit is given back | `CLAIMED`, by a new claim with the same key |

- **Key** (`stepKey`, unique): `lead:<leadId>:<n>` for campaign and follow-up calls, where `n` is `Lead.callAttempts + 1`;
  `outreach:<sequenceId>:<step order>:<number>` for outreach steps.
- **Transaction A, claim** (`services/calling-service/src/services/callClaim.ts`):
  1. Lock the campaign row (`FOR NO KEY UPDATE`, scoped to the org). If the request names a run, the campaign must be `RUNNING` with that `jobId`.
  2. The lead must be waiting and `callAttempts` must equal the number the caller read when the run was made. If not: 409.
  3. If another lead of the campaign with the same number was contacted after this lead became due (or ever, if it has no due date), set
     `SKIPPED_DUPLICATE`: 409.
  4. `UPDATE Lead` to `CALLING`, `callAttempts + 1`, where status and attempts are still what was read. One row, or 409.
  5. Insert the attempt. Take one unit with an update that only matches below the limit. Over the limit, everything rolls back: 429.
- **Vendor request**, after the commit, with nothing in between.
- **Transaction B, settle:** accepted, unknown or released, each only from the states above. It also writes the `CallLog` and moves the lead from
  `CALLING` to `CALLED`, `CALL_UNKNOWN` or back. If a user has re-armed the lead meanwhile, the re-arm stays.

Nine concurrent claims per lead from three processes gave 40 claims for 40 leads. Prisma's `updateMany` sends one `UPDATE … WHERE`, so it is a safe
compare-and-set.

| Crash in | Point | What the next run does |
|---|---|---|
| `core` | before the request, or between leads | Calls the lead |
| `core` | while `io` works on it, or after the answer | `io` finishes and records it. Lead is not waiting: skipped |
| `io` | before A commits | Nothing was written. Calls the lead |
| `io` | after A, before the request leaves | Marked unknown after 2 minutes. A missed contact, by design |
| `io` | request in flight, or answered but not recorded | Unknown after 2 minutes. The webhook corrects it |
| `io` | after B | Skipped |

**2. Intentional repeats.** A start or follow-up run stores each lead's `callAttempts` in the job. That number is the token: a second copy, a rerun
or a late job carries the old one and gets 409, even if the lead is waiting again after a no-answer. Only something that sets a waiting status
gives a new attempt: the no-answer path, or "schedule follow-up". `callCompletedWorker` may set `PENDING_RETRY` only if the finished call is the
lead's latest attempt, or a replayed job (CAL-037 switches them on) would re-arm a lead nobody asked for.

**3. Unknown results.**
- calling-service marks one at once on a timeout, reset, 5xx or any other unclear answer. The sweep marks claims older than 2 minutes (the request
  times out at 30 s).
- Vapi's API definition (`api.vapi.ai/api-json`, read today) has **no idempotency key on `POST /call`**, so a repeat is never safe. It has `name`,
  up to 40 characters "for your own reference", and returns it on the call object that webhooks carry. We send the attempt id (a UUID) as `name`.
- The webhook, when it finds no `CallLog`, looks up `call.name` and settles the attempt as accepted. That the live webhook includes `name` is
  documented, not tested. Without it the attempt stays unknown, which is safe.
- `GET /call` can be filtered by phone number id and time but not by name. Asking Vapi is possible later; not needed now.

| Vendor answer | Result |
|---|---|
| Refused connection, DNS failure, unreachable, our breaker open | Release, 503. Lead waits |
| 401, 402, 403, 429 (our account, not this person) | Release, 503. Lead waits |
| 400, 404, 422 | Release, 422. Lead `FAILED`, as today |
| Everything else, or 2xx without an id | Unknown, 504 |

**4. Order at dial time.** Everything that can refuse runs fresh, before the claim, so a refusal never leaves one behind.
- Worker: run still current, quota, lead waiting, call window and best time.
- calling-service: prompt, consent, DNC, compliance, trial cap (now also counting claimed and unknown attempts), outbound number, Vapi key and
  breaker, then A (quota again, atomically), then the request. **The missing spend cap (follow-up) goes just before A.**
- The worker acts on the answer: 200, 409, 422, 504 next lead; 451 as today; 429 pause; 503 or no connection: hand the job back for 30 s; anything
  else: leave the lead, carry on, try again at the end. After 20 rounds with no lead handled the campaign is `STOPPED`, its leads untouched. A lost
  answer needs no special case: asking again is safe. **The worker never marks a lead `FAILED` because of an exception.**

**5. Metering once.** The unit is taken in A and given back only by the `CLAIMED` to `RELEASED` change, in one transaction. `units` on the row
records it, so `sum(units)` for a month equals `callsMade` (sandbox calls take none, as today). **Found on the way:** `meterAndCharge` does not hold its limit. With a limit of 5,
nine calls at once all passed; with the conditional update five did. It moves to that shared code (`chargeInTx`).

**6. Stuck campaigns.** The sweep (`campaign-service/src/workers/sweep.ts`) is a plain 60 s timer, not a BullMQ repeat job: repeat jobs vanish with
Redis (tested), and with `WORKER_CONCURRENCY=1` a running campaign blocks them.
- A `RUNNING` campaign with a `jobId`, unchanged for 60 s, whose job is missing, failed or completed becomes `STOPPED` (a new value; `status` is
  text). Nothing is started. The user presses start, and only waiting leads are called. Worst case is under 3 minutes.
- Start is a compare-and-set to `RUNNING` with a new `jobId`, then the enqueue; a failed enqueue sets `STOPPED`. The second click gets today's 400.
- Cancel writes `CANCELLED`; the Redis flag goes away. An old loop sees another `jobId` and stops, and no claim succeeds after cancel answers.
- **Slots leak (not in the spec).** After two crashes `acquireSlot` refuses for ever, because each try renews the counter's expiry (tested). Use a
  sorted set keyed by job id, with an expiry per member. When a slot is refused, delay the same job instead of adding one, so `jobId` stays right.

**7. BullMQ settings: defaults kept** (30 s lock, one stall, `attempts: 1`). The claim is the protection, so a longer lock only slows recovery. After a
`SIGKILL` the job restarted in 60 s. **The loop stays.** One job per lead would need thousands of jobs, plus new code for cancel, progress, slots
and completion, and would still need the claim. Progress updates must not fail the job: they throw when Redis has lost it (tested).

**8. Shutdown.** `watchWorker`, which every worker already calls (guarded by CAL-067's test), registers the worker and installs the signal handler
once. `guardApp` in `wire.ts` notes the server. So all standalone services are covered without edits; `edge` and services without workers do not change.

| Time | Step |
|---|---|
| 0 s | `stopping` aborts: loops start no new recipient. Close the server and idle connections, `worker.close()` on all |
| 12 s | `giveUp` aborts: a pending Vapi request is cut and marked unknown; `core` stops waiting for `io` |
| when all closed, or at 20 s | Flush Sentry (2 s at most), exit 0 |

- The campaign loop hands its job back with `moveToDelayed` and `DelayedError`. Four `SIGTERM`s in one job left the stall count at 0 and it finished.
- A job still running at 20 s is cut and later picked up as stalled. For calls the claim covers it.
- CAL-067's process handlers stay; an error during shutdown is logged and shutdown goes on. The handler is not installed when `NODE_ENV` is `test`.
- OpenTelemetry is off everywhere today (`Resource is not a constructor`, tested). If repaired, its own `SIGTERM` listener runs beside this one.
- `stop_grace_period: 30s` on `core` and `io` (`docker-compose.compact.yml`, `docker-compose.tiny.yml`) and, in `docker-compose.yml`, on campaign, calling,
  billing, crm and notification. `docker-compose.prod.yml` inherits it.

**9. Human decisions: defaults and where each lives.**

| Question | Default | Where to change it |
|---|---|---|
| Is a missed contact preferred to a possible second one? | Yes | `markUnknown()` in `shared/src/claims/index.ts`: the one place that sets `CALL_UNKNOWN` |
| Does an unknown attempt keep its unit? | Yes | `UNKNOWN_KEEPS_UNIT = true` in the same file; `false` gives it back when marked |
| Make postponed calls work? | Needs approval | The last commit, see below |

**Postponed calls: separate last commit.** The sweep starts a run for leads in `PENDING_CALL_WINDOW` that are due, if the campaign is `COMPLETED` and
the org is `ACTIVE` or `TRIAL`. It uses the same start function as the button, so every check runs again. Start also includes these leads.
Cancelled, paused, stopped and failed campaigns are never started by it. The dates are in Postgres, so a restart loses nothing.
**If it is left out**, nothing changes for these leads: they stay `PENDING_CALL_WINDOW`, are never called on their own, and a tenant can only use "schedule
follow-up". Criterion 6 is then not met. The earlier commits already drop the job that nothing handles. If it is merged, leads postponed before the
deploy are called within minutes of it.

**10. What the tenant sees.** The campaign page shows "Result unknown: may have been contacted" with the time on the lead, and a count at the top. Labels
for `CALLING`, `SKIPPED_DUPLICATE` and `STOPPED` ("Stopped before finishing. Press Start to continue."). **Start Calls** must also appear for `STOPPED`,
`CANCELLED` and `PAUSED_QUOTA`; today the last two have no button. "Schedule follow-up" re-arms, unchanged.

### PR 2 (email): same claim, same migration
Checked only as far as needed. The claim, charge and settle functions take the channel, so email adds keys, not design:

| Sender | Key | Note |
|---|---|---|
| Marketing | `marketing:<campaignId>:<sha256 of address>` | Claim a batch in one insert that skips existing keys, charge that many, send only those |
| Cold | `cold:<recipientId>:<step order>` | **Independent of the job id**, so CAL-037's criterion 12 holds: old and new id, one email. Remove finished jobs at once, so a deferred step can be queued again |
| Outreach email | `outreach:<sequenceId>:<step order>:<sha256 of address>` | |
| Automation | `automation:<runId>:<step>` | |

The three `UNKNOWN` enum values below are the only extra schema this needs, so **one migration** saves a second production run. They are unused
until PR 2, except the outreach one.

### Schema
Additive: one table, two enums, three enum values. Agents can't write the migration folder. db-migration edits `schema.prisma`; then **Kavinda runs this
once**, from the worktree, after `npm ci`. **Never `prisma migrate dev`** (CAL-017). Both sides are schema files, so existing drift can't appear and no
database is needed.

```bash
cd /Users/silva/dev/callora-cal-081 && D=shared/src/prisma/migrations/20261226000000_contact_attempt && mkdir -p "$D" \
  && git show origin/main:shared/src/prisma/schema.prisma > "${TMPDIR:-/tmp}/cal081-before.prisma" \
  && npx --no-install prisma migrate diff --from-schema-datamodel "${TMPDIR:-/tmp}/cal081-before.prisma" \
     --to-schema-datamodel shared/src/prisma/schema.prisma --script > "$D/migration.sql" \
  && cat "$D/migration.sql"
```
Expected (this is the tool's output for the schema I tried; it applied in one transaction and left no difference):
```sql
CREATE TYPE "ContactChannel" AS ENUM ('CALL', 'EMAIL');
CREATE TYPE "ContactAttemptState" AS ENUM ('CLAIMED', 'ACCEPTED', 'UNKNOWN', 'RELEASED');
ALTER TYPE "EmailSendStatus" ADD VALUE 'UNKNOWN';
ALTER TYPE "ColdSendStatus" ADD VALUE 'UNKNOWN';
ALTER TYPE "OutreachRecipientStatus" ADD VALUE 'UNKNOWN';
CREATE TABLE "ContactAttempt" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "channel" "ContactChannel" NOT NULL,
    "stepKey" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "campaignId" TEXT,
    "leadId" TEXT,
    "recipientId" TEXT,
    "state" "ContactAttemptState" NOT NULL DEFAULT 'CLAIMED',
    "units" INTEGER NOT NULL DEFAULT 0,
    "vendorId" TEXT,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),
    CONSTRAINT "ContactAttempt_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ContactAttempt_stepKey_key" ON "ContactAttempt"("stepKey");
CREATE UNIQUE INDEX "ContactAttempt_vendorId_key" ON "ContactAttempt"("vendorId");
CREATE INDEX "ContactAttempt_state_claimedAt_idx" ON "ContactAttempt"("state", "claimedAt");
CREATE INDEX "ContactAttempt_organizationId_campaignId_destination_idx" ON "ContactAttempt"("organizationId", "campaignId", "destination");
CREATE INDEX "ContactAttempt_leadId_idx" ON "ContactAttempt"("leadId");
ALTER TABLE "ContactAttempt" ADD CONSTRAINT "ContactAttempt_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ContactAttempt" ADD CONSTRAINT "ContactAttempt_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
```
- **Any `DROP`, or an `ALTER TABLE` on another table, means stop.** `campaignId` is set only for campaign calls (never outreach) and has no foreign key.
- `Lead` and `Organization` get a `contactAttempts` relation field; no column changes.
- **Deploy order:** migration, `io`, `core`. `deploy.yml` already migrates first. Old code ignores the table. An old `core` with a new `io` is safe: a
  request without an attempt number uses the lead's current one, and a 409 at worst marks a handled lead `FAILED`. A new `core` with an old `io` has
  no claim for those seconds, so do it with no campaign running. Not live, so no more is needed.

### Contract
```ts
// shared/src/claims/index.ts. Everything takes a transaction; the org always comes from the caller's own row or token
claimStep(tx, { organizationId, channel, stepKey, destination, units, campaignId?, leadId?, recipientId? }): Promise<string | null>; // null: key in use
markAccepted(tx, id, vendorId): Promise<boolean>;  markUnknown(tx, id): Promise<boolean>;  releaseStep(tx, id): Promise<boolean>;
expireClaims(olderThanMs): Promise<number>;        // CLAIMED to UNKNOWN; campaign leads from CALLING to CALL_UNKNOWN
// shared/src/quota/index.ts
chargeInTx(tx, organizationId, kind, units): Promise<void>; // throws QuotaExceededError; meterAndCharge wraps it
// shared/src/shutdown.ts
export const stopping: AbortSignal, giveUp: AbortSignal;   // trackWorker / trackServer are called by wire.ts
// POST /internal/call takes attempt and runId as well. 409 { error: "already_handled" | "duplicate" | "run_stopped", state? }, 422, 503, 504
```

### Changes by owner
Order as listed. One backend-dev does all backend work (24 files), an exception to one service per task: the parts only work together.
It includes two `bundles/*/src/index.ts` files, which no role owns. Don't commit `shared/src/prisma/generated/**`.

**db-migration** — `shared/src/prisma/schema.prisma`. Then the human command above, and commit the new folder.

**backend-dev** — one commit per bullet
- [ ] `shared/src/`: `claims/index.ts`, `shutdown.ts` (new); `quota/index.ts`; `observability/wire.ts`, `sentry.ts` (`closeSentry`), `index.ts`; `index.ts`.
- [ ] `services/calling-service/src/`: `services/callClaim.ts` (new); `services/vapi.ts` (checks, claim, request, settle); `services/vapiClient.ts` (`name`,
  `giveUp`, ready check, error classes); `lib/circuitBreaker.ts` (an error code for "open"); `routes/internal.ts` (both call routes); `routes/webhook.ts`
  (match by `name`). The demo call keeps `meterAndCharge` and no claim.
- [ ] `services/campaign-service/src/`: `lib/campaignRun.ts` (start; new); `workers/sweep.ts` (new); `workers/campaignWorker.ts`; `workers/index.ts` (token, slot
  delay, sweep); `workers/callCompletedWorker.ts` (latest attempt only); `lib/tenantConcurrency.ts`; `routes/campaigns.ts`. In the follow-ups route: add
  `organizationId` to both lead queries, stop on `stopping`, and write the result only if the lead is still on that attempt. In `GET /:id`: add the
  unknown attempt's time.
- [ ] `services/notification-service/src/workers/outreachOrchestratorWorker.ts`: send sequence id and step order; advance only if `currentStep` is unchanged and the
  recipient is still `ACTIVE`; on 409 follow `state` (accepted: advance; claimed: wait 5 minutes; unknown: `UNKNOWN`, no later step). Stop on `stopping`.
- [ ] `bundles/{core,io}/src/index.ts`, `services/platform-service/src/worker.ts`: remove their own signal handlers.
- [ ] **Last, separate commit:** postponed calls (`sweep.ts`, `campaignRun.ts`, and the waiting statuses in `callClaim.ts`).

Leave the Vapi key check at the top of `campaignWorker.ts`: it keeps campaign calls off in the compact stack until CAL-069.

**frontend-dev** (5 files) — `frontend/src/app/(dashboard)/campaigns/[id]/page.tsx`, `campaigns/page.tsx`, and in `components/`: `campaign-controls.tsx`,
`campaign-progress.tsx`, `lead-call-details.tsx`. No new Server Action.

**devops** (4 files) — the three compose files; `.github/workflows/ci.yml`: a `restart-safety` job with Postgres and Redis.

**qa** — below. **security-reviewer** — `docs/reviews/CAL-081-security.md`: the claim, the vendor table, the webhook match, the last commit; runs criterion 12.

### Cross-cutting checks
- **Tenant scoping (rule 1):** claim, start, follow-ups and unknown times filter by the caller's org. The webhook takes the org from the attempt row, after the signature.
- **Secrets (rule 2):** unchanged; the Vapi key is still read through `getServiceSecret`. **Audit log:** window and DNC entries as today.
- **Quota (rule 4):** atomic in the claim. **Spend cap:** still missing on this path; a go-live follow-up in the spec.
- **DNC, consent, window (rule 5):** same checks, now also after every interruption. None is removed or cached.
- **Webhook signatures (rule 6):** untouched. The match runs after verification and can only settle an existing attempt.
- **GDPR (CAL-070):** deletion keeps the org row, so nothing cascades. It must delete `ContactAttempt` by `organizationId` and export it. Never log `destination` or `stepKey`.

### Tests required (qa)
Numbers in brackets are the acceptance criteria.
1. **[1-10, 19] `tests/integration/repeat-calls.check.mjs`**, named and guarded like `key-access-log.check.mjs`: local database only, never skipped, not part of `test:all`.
   It starts the built `core` and `io` bundles.
   - **Isolation:** each case has its own Postgres database (`CREATE DATABASE … TEMPLATE`), Redis database number, ports below 32768 and fake vendor. Four cases run at a time.
   - **Preload, only under `tests/fixtures/`** (`node --require`): sends `api.vapi.ai` to the fake vendor, shortens BullMQ locks and the sweep, and lets a
     case open or close the call window. No production code or setting can point at another vendor. The redirect, locks and window parts worked on the real bundles.
   - **Kill points are events, not sleeps:** the vendor holds its answer until told; a Postgres trigger or row lock holds a transaction. Wait by polling with a limit.
   - **Cases:** the crash table; the 18 above; two leads with one number; follow-ups killed, then clicked again; outreach killed; DNC added and window closed while down;
     quota reached mid-run; due retry; second stall; a job deleted from Redis; postponed leads (last commit only).
   - Always assert requests per number, final states, and `callsMade` equal to `sum(units)`.
   - **Time:** each of my real-bundle runs took about 5 s, so roughly a minute in all on CI. If it goes over, raise the parallel count; don't cut cases.
   - Run the kill and `SIGTERM` cases once against `main` and record that they fail.
2. **[11] Same file:** `SIGTERM` for `core` and `io`, idle and mid-campaign, with a vendor that never answers: exit 0 within 25 s, stall count 0. For the other entry
   points, a guard in `tests/crash-guard.test.ts`: `watchWorker` tracks the worker, and no entry point has its own signal handler.
3. **[20] Cross-tenant negatives, on real Postgres:** org B can't claim, start, run follow-ups for, re-arm or see the unknown time of org A's lead. A webhook naming
   org A's attempt settles only that row.
4. **Claims:** every state change, twice and concurrently; release restores status, attempts and unit, including across a month end; a re-arm during a call survives.
5. **Vendor table:** one test per row, plus a throw after the claim. **Webhook:** no `CallLog` and a known, unknown or malformed `name`; a late answer after a re-arm.
6. **Quota:** nine concurrent `meterAndCharge` with a limit of 5 pass five. All kinds that use it.
7. **Worker:** one test per answer in decision 4; no path writes `FAILED` on an exception; old-form jobs (`leadIds` only) still work.
8. **Frontend [21]:** typecheck; manual check of the labels, count and Start button.
9. Update `campaign-worker-fire-and-forget.test.ts`, `trialCallCap.test.ts`, `vapiWebhook.test.ts` and `tests/_stubs/callora-shared.ts`. Then the full build and `npm run test:all`.

### Risks & rollback
- **A person may be missed** when `io` dies between claim and request. Accepted by the spec; shown to the tenant.
- **`meterAndCharge` becomes strict** for Places, Gemini, email and calls. An org at its limit is refused where a burst used to slip through.
- **A bug in the claim stops all calls.** It fails closed: no claim, no call.
- **Vapi answers 400 for account limits too** ("limits, validation, missing resources"). Such a lead ends `FAILED`, as today, and can be re-armed.
- **Shutdown takes up to 20 s** and ends in-flight follow-up requests. The lead stays `CALLED`; its result arrives by webhook.
- **Rollback:** stop campaigns, set outreach recipients with status `UNKNOWN` to `STOPPED` (the old code can't read `UNKNOWN`; never `ACTIVE`, which calls them again), redeploy the previous images, keep the table. Leads in `CALLING` or `CALL_UNKNOWN` are not in the old start list, so they are not
  called again. The old restart problem comes back. Reverting only the last commit switches postponed calls off.

### Order
1. db-migration, then the human command. At the same time: backend-dev on `shutdown.ts`, devops, and frontend-dev against the status names above.
2. backend-dev: `shared`, calling, campaign, notification, bundles, last commit. qa writes the harness against today's code meanwhile.
3. qa finishes, then the security review and criterion 12, then merge. Then PR 2, then CAL-037 (its order is right).

### Notes on the spec
- **Criterion 12 can't run as written:** `core` has no Vapi keys in the compact stack, so the campaign becomes `FAILED` at once (CAL-069). Use a local override file with dummy keys and a sandbox org.
- **Criterion 6** depends on the last commit.
- Outreach calls that end as unknown are held for good; the re-arm action exists only for leads.

### Follow-ups to file (not in this item)
- **Consent is read from the wrong lead (High, legal, before go-live):** `preflight` (`services/calling-service/src/services/vapi.ts`) takes the first lead in the org with the same number,
  not the lead being dialled, so another lead's consent or do-not-call flag can decide.
- Demo call: a second click is a second call. Low.
- Outreach results: the webhook sends `OTHER`, which `routes/outreachInternal.ts` rejects with 400, so those results are lost. Low.
- OpenTelemetry has never started with the installed version (decision 8). Low.

## Log
- 2026-12-25 product-owner: spec written
- 2026-12-25 architect: technical plan added
- 2026-12-25 main session: Kavinda accepted the defaults (D-012 in the CAL-070 branch): no second contact, the unknown attempt keeps its charge, postponed calls start once this protection is in
- 2026-12-25 main session: also cover CAL-073 review finding 3. If the Vapi key can't be read, pause the campaign and take no unit; today each lead is charged against the quota and marked `FAILED`
- 2026-12-25 Kavinda ran the migration command; main session: all migrations apply to an empty Postgres 17, no DROP
- 2026-12-25 backend-dev and main session: campaign and outreach workers, then postponed calls as the last commit. Added to the plan for postponed calls: a run that starts by itself reserves the spend cap first, and doesn't start without an answer; a call due more than 7 days ago waits for Start; the page says how many calls will start by themselves and can cancel them; best time postpones a lead once at most
- 2026-12-25 main session, to know: a campaign that can't call (no AI prompt, no phone number, repeated 500s) becomes `STOPPED` after about 10 minutes with its leads unchanged; before, they were marked `FAILED`. A missing Vapi key pauses it
