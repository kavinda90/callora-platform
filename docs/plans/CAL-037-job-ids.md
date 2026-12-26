# CAL-037 — Job ids BullMQ accepts, without switching on unsafe work

needs-approval: yes (production behaviour: AI cost, customer webhooks, number purchases; email campaigns are switched off) · type: bug · owner: architect, then backend-dev, qa · services: calling, campaign, lead, crm, notification, `tests/` · order: CAL-067, then CAL-081, then this item

## Spec

**Problem.** BullMQ 5.76.4 rejects a custom job id that contains `:` unless `split(":")` gives exactly three parts (`Custom Id cannot contain :`,
`bullmq/dist/cjs/classes/job.js:1037-1039`). Many jobs are therefore never queued. The `jobId` given with `repeat` is not checked: it goes into the
repeat key, and BullMQ builds its own id. Read from the code and the installed library; nothing was run.

**User story.** As a tenant, when I ask for something that runs in the background, it runs once, or I am told it can't, and nothing reaches anyone
without the checks the law and our plans require.

### Every job id today

| Where | Id | Today | On failure | Decision |
|---|---|---|---|---|
| calling `routes/webhook.ts:292` | `callCompleted:<call>` | rejected | logged, Vapi gets 200 | switch on, with criteria 3 to 5 |
| calling `routes/internal.ts:33` | `provision:<org>` | rejected | unhandled, can crash `io` (500 after CAL-067) | switch on, with criteria 6 and 7 |
| calling `routes/internal.ts:48` | `release:<org>:<ts>` | by luck (3 parts) | n/a; no caller found | rename |
| calling `routes/internal.ts:82`, `workers/numbersWorker.ts:47` | `rotate-one:<id>:<ts>` | by luck | n/a | rename |
| calling `workers/numbersWorker.ts:86,100` | `rotate-pool:weekly`, `reputation-scan:daily` | accepted (repeat ids are not checked) | n/a | **keep**: renaming leaves the old schedule in Redis, so it would run twice |
| crm `routes/webhooks.ts:352,386` | `delivery:<row>` | rejected | unhandled, can crash `core` (500 after CAL-067); row stays `PENDING` | switch on, with criteria 8 and 9 |
| notification `lib/webhookEmit.ts:47` | `delivery:<row>` | rejected | swallowed; row stays `PENDING`, later webhooks for the event get none | switch on, same |
| notification `routes/emailMarketing.ts:261` (send) | `dispatch:<campaign>` | rejected | 500; campaign stuck `SENDING` | keep **off** |
| `emailMarketing.ts:297` (schedule) | same, delayed | rejected | 500; stuck `SCHEDULED` | keep **off** |
| `emailMarketing.ts:347` (resume) | `dispatch:<campaign>:resume:<ts>` | rejected | 500; stuck `SENDING` | keep **off** |
| `workers/emailCampaignWorker.ts:83` | `dispatch:<campaign>:<ts>` | by luck, never reached | n/a | off; rename |
| `emailMarketing.ts:1047` (automation start) | `tick:<run>` | rejected, never reached | logged; run row stays `RUNNING` | keep **off** |
| `workers/emailAutomationWorker.ts:54,108` | `tick:<run>:<step>` | by luck, never reached | n/a | off; rename |
| `emailAutomationWorker.ts:126` | `tick:<run>:<step>:<ts>` | rejected, never reached | run marked `FAILED` | off; rename |
| notification `workers/coldSequenceTickWorker.ts:88` (not on the CAL-037 row) | `cold-send:<recipient>:<step>` | by luck, **running** | n/a | rename, after CAL-081 |

### What wakes up, and what is missing

**1. `callCompleted`** (consumer: campaign `workers/callCompletedWorker.ts`). It does this, in order:
- On a completed call with a transcript it calls lead-service `/internal/qualify`: one **Gemini** request, lead score, notes and status written, the
  call summary replaced, and the org's first-qualified milestone set. Usage is charged after the request.
  **Missing: quota check before the request, and any spend-cap check (CLAUDE.md rule 4).** Include both here (criterion 3).
- On no answer or voicemail the lead becomes `PENDING_RETRY`. No call is placed. Starting the campaign again would include these leads, through the
  existing dial path (DNC and consent in calling-service, call window in the campaign worker). `/followups` does not pick them up: no `nextCallAt` is set.
- At score 60 or more, one **email** to the org's first admin. It is our service mail to our own customer, not prospect mail: not metered, no spend
  cap, no suppression check, only a generic unsubscribe link. Default: allow it, like the welcome mail.
- A progress event to the dashboard. No SMS, no call, no customer webhook.

**2. `provision`** (consumer: calling `workers/numbersWorker.ts`). It buys a **phone number** from Vapi (a monthly cost to us) and writes
`OrgVapiNumber` and the org's number fields. Nothing is dialled. The signup wizard requires a payment method and business profile; there is no org
status check (added in criterion 6) and no spend cap. The same purchase already happens synchronously at checkout, so no new cap is added.

**3. Tenant webhook delivery** (consumer: crm `workers/webhookDeliveryWorker.ts`). Signed **POSTs to a customer's URL**, up to three attempts, with
status and the first 1000 characters of the response saved where the tenant can read them. No vendor cost, so rules 4 and 5 do not apply. **Missing:
a destination check.** Only `https` is required and redirects are followed, so a tenant's server can redirect us to internal `http` routes, which have
no login (CAL-082), and read the answer. One of them buys a number. Include the check here (criteria 8 and 9).
Sources are the test and redeliver buttons and email opened/clicked (in production only once CAL-030 lands).

**4. Email campaigns. Keep off.** Fixing the ids would send bulk mail through Resend to every list member, writing `EmailSend` rows and counters.

| Check | State |
|---|---|
| Quota | per batch, before sending |
| Suppression | yes, when the list is gathered, not again per batch |
| Spend cap | **missing** |
| Unsubscribe | **missing**: no link, no `List-Unsubscribe` header, no sender postal address (CAN-SPAM, CASL) |
| Repeat safety | **missing**: pause drops queued batches and resume sends to the whole list again; a paused dispatch re-queues itself for ever, beside the resume job |

Scheduled sending is broken a second way: the job only sends a `SENDING` campaign and nothing moves `SCHEDULED` to `SENDING`.

**5. Email automations. Keep off.** The only trigger that exists is campaign-complete, which passes no email address, so today's code would write
run rows and send nothing. The send step has no unsubscribe or spend cap, and its suppression check fails open. A `BRANCH` through a `WAIT`-free
path can loop. It must not come on as a side effect of switching campaigns on.

The renamed `release`, `rotate-one` and `cold-send` jobs already run; renaming switches nothing on. `release` hands a number back to Vapi,
`rotate-one` releases and buys one, and cold send keeps its checks.

### Rows left from before the fix
A rejected job was never stored in Redis, and none of the newly working consumers scans the database, so **nothing old starts by itself**. Do not
write a backfill or re-queue script.

| Rows | What happens |
|---|---|
| Campaigns `SENDING` or `SCHEDULED` (any age) | Nothing is sent. Send, schedule and resume are off. The item that switches campaigns on must reset them to `DRAFT`, never dispatch them |
| `EmailAutomationRun` `RUNNING` | Never run. Same item closes them |
| `WebhookDelivery` `PENDING` | Never sent unless a tenant presses redeliver |
| Finished calls with no follow-up | Not backfilled. A replayed Vapi event for one is covered by criterion 4 |
| `TenantProvisioning` `PENDING` | The user or an operator can start again; an org with an active number buys nothing |

### De-duplication, repeats and partial failure
BullMQ ignores an `add` whose id belongs to a job still stored, finished or not, and reports no error. On most queues failed jobs are kept for ever.
- **Call follow-up** (meant: once per call). One id per call would be wrong: Vapi can report "ended" without a transcript and then send the report,
  and the second would be ignored. Finished jobs on this queue are also trimmed, to as few as 100 by the every-minute job (`campaign-service/src/lib/queue.ts:17`), so the id alone cannot stop a late replay.
  Criteria 4 and 5.
- **Provisioning** (meant: one purchase per org at a time). A permanent id would make every retry after a failure do nothing while answering 202.
  Use BullMQ `deduplication`, which lasts only until the job finishes (criterion 7).
- **Webhook delivery** (meant: once per row). A new id per row keeps that; redeliver makes a new row. Delivery is at least once: a retry carries the
  same `x-callora-delivery` header.
- **Rotate and release**: the timestamp never de-duplicated; unchanged.
- **Cold send** (meant: once per recipient and step). The new id does not match old ones, so a queued or failed old job no longer blocks a second
  send. CAL-081's claim must cover that (criterion 12).

**Boundary with CAL-081.** CAL-081 owns claiming each recipient (campaign calls, marketing batch, cold send) and closing workers on shutdown. This
item adds neither. **Merge CAL-081 first**: criterion 12 depends on its claim. CAL-067 (worker error logging) merges before both; rebase on it.

### Acceptance criteria
1. Every job that is meant to run (`callCompleted`, `provision`, `release`, `rotate-one`, webhook `deliver` from all three places, `cold-send`, the
   automation and dispatch renames) is accepted by the installed BullMQ's own option validation, tested with the id each call site builds, including
   an org or row id that contains `:`. Against today's ids the test fails.
2. A guard test fails on any job id or deduplication id containing `:` in `services/*/src`, `shared/src` or `bundles/*/src`, including one first put
   in a variable. The only exceptions are the two repeat ids, listed by name. Shown to fail on today's code.
3. `/internal/qualify` makes no Gemini request when the org has no subscription, has used its token limit, or is refused by the spend cap, or when
   the cap check cannot be completed. It answers 429 (503 for an incomplete check) and changes no lead. An allowed request reserves spend and records tokens.
4. Each call is qualified, and its admin email sent, at most once, however many end events arrive: the same report twice, concurrently, or again after
   the finished job has been removed from Redis.
5. "Ended" without a transcript followed by the report qualifies the call once. Nothing after the Gemini request or the email can make the job fail
   and retry (a failed progress event is only logged).
6. A `provision` job buys nothing for an unknown, `SUSPENDED` or `CANCELED` org, or one with an active number. It makes one attempt: a failure after
   the purchase does not buy again on its own.
7. Two provision requests for an org while one is waiting or running give one purchase. After it fails, a new request runs.
8. Delivery connects only to public addresses: loopback, private, link-local and single-label or internal host names are refused, judged on the
   address actually connected to (including after DNS changes), over `https` outside development. The delivery row is `FAILED` with a fixed message
   and the request is not sent.
9. A redirect is not followed: a test endpoint answering 307 to an internal URL gets one request, the internal URL gets none, and the row is `FAILED`.
10. Campaign send, schedule and resume answer 409 `email_campaigns_unavailable` and change no row and queue nothing. Automation start creates no run
    and queues nothing. Both are switched in code, not by an environment variable. Test send, pause and editing drafts work as today.
11. Started with old `SENDING`, `SCHEDULED`, `RUNNING` and `PENDING` rows and an empty Redis, the services send, call, post and buy nothing for them.
12. A `cold-send` job for a recipient and step already claimed or sent, queued under the old id and again under the new one, sends one email.
13. Typecheck and `npm run test:all` pass; tests that expect the old ids are updated. No schema, migration or compose change.
14. Manual, on a staging stack with test keys and a public test endpoint: press webhook "test" and see one signed request and a `SUCCESS` row; finish
    one test call with `LEAD_SERVICE_URL` set and see one summary and at most one email; press campaign "send" and see the message, with no mail sent.

### Out of scope
- Switching campaigns and automations on; claims and shutdown (CAL-081); async error handling (CAL-067); Resend routing (CAL-030); login on internal
  routes (CAL-082); changes to compose or `.env` files.

### Follow-ups to file (not fixed here)
- **Email campaigns and automations**, after CAL-081: unsubscribe link and header, postal address, spend cap, pause and resume, scheduled sending,
  `RESEND_API_KEY` through `getSecret` (CAL-074), which sender domains a tenant may use, and resetting old rows.
- Call-window deferrals are queued as `campaign-call`, which no worker handles, so deferred leads are never called (`campaignWorker.ts:123,176`).
- The compact stack gives `core` no `LEAD_SERVICE_URL` (no call is qualified in production) and `edge` no `CALLING_SERVICE_URL` (signup can't reach
  provisioning). No code moves `TenantProvisioning` to `READY` or `FAILED` after the job.
- `rotate-one` retries can release and buy repeatedly; checkout provisioning and the job can buy at the same time.

### Compliance / security notes
- CLAUDE.md rule 4 is added for call qualification. No new dial or prospect email path is opened; rule 5 code is not touched.
- The switch-off in criterion 10 is a legal safeguard and must not be removed without the follow-up item.
- Webhook destination checks (8, 9) need security review.

### Question for Kavinda
- Must email campaigns work at launch? **Default in this spec: no.** They have never sent in production and stay off, with a clear message, until the
  follow-up lands. If yes, that item becomes a go-live blocker and needs your sender postal address policy (ours or each tenant's).

## Technical plan

Checked against `9312f03` on 2026-12-25. The branch is behind `origin/main` (it lacks CAL-170 and the merged form of CAL-160/161): rebase before
building. **Run:** BullMQ 5.76.4's own `Job.validateOptions` on each id shape, Node 22's `BlockList`, URL parsing and `lookup` hook, all in
memory. **Only read:** everything else, including BullMQ's Lua scripts. No service, test, Redis or Postgres was started.

### 0. The spec against today's code

| Spec | Today |
|---|---|
| "Every job id" table | The ids are all still there, on other lines (section 2). 19 contain `:`. The D-009 id in campaign-service is gone |
| `release`: "no caller found" | **Wrong now.** billing calls it for a deleted organisation (`billing.ts:784`, CAL-070) |
| `/followups` doesn't pick up retries, no `nextCallAt` | **Wrong now** (CAL-164, CAL-171). A lead not reached becomes due after the campaign's delay; Start and "Run follow-ups" then call it. A due retry that Start finds outside calling hours is postponed, and the sweep calls it later |
| At score 60 or more, one admin email | **It never sends.** The prompt asks for a score of 1 to 10 (`gemini.ts:164`) and the pages show `/10`, but the worker requires 60 (`callCompletedWorker.ts:171`). Question 3 |
| No organisation status check before buying a number (criterion 6) | **Done** (CAL-124, `isOrgBlocked`); it also refuses `PAST_DUE`. An unknown organisation is refused too |
| The same purchase already happens at checkout | Not in production: `io` has no `CALLING_SERVICE_URL`, so billing skips it |
| Campaign send, schedule and resume (criterion 10) | **Done at the routes** (CAL-126 b), with a fixed 409 and no constant. The workers and automations are still open |
| Resume sends to the whole list again | **Fixed**: `mailedAlready()`. A batch that is killed can still send twice (CAL-169) |
| The automation's suppression check fails open | **Fixed** (CAL-054, `sendCheck`) |
| Blocked organisations | New since the spec: delivery, dispatch and ticks stop for them (CAL-124). Qualification of a call that took place deliberately goes on (CAL-124 plan, test 7); keep that |
| CAL-081 claims every recipient, and criterion 12 relies on it | Calls only. Email claims are CAL-169, not built |
| Call windows: deferred leads are never called | **Fixed** (CAL-081). `core` still has no `LEAD_SERVICE_URL`, and `edge` no `CALLING_SERVICE_URL` |
| Demo calls | The webhook returns before the job for them; the demo route qualifies by itself, once |

**Criteria.** Open: 1 to 5, 7 to 9, 11, 13, 14. Partly done: 6 (one attempt is missing), 10 (above).

**Two criteria change; product-owner to confirm (question 5):**
- **12 moves to CAL-169.** `cold-send:<recipient>:<step>` is accepted today, and cold email is off (`COLD_EMAIL_SENDING_ENABLED`). Failed jobs are
  kept for ever, so the old id is what stops a recipient whose send failed, or may have gone out, from being queued again. A new id without
  a claim removes that and breaks D-012.
- **1 no longer covers the campaign and automation ids** (8 places). They stay off by a constant, and the right ids depend on the claims
  (no 30-second requeue, no separate resume id). CAL-169 renames them with CAL-157. So CAL-169 is **not** needed before this item, only before
  anything there is switched on.

**Found on the way, fixed here because this item would expose them:**
- `/internal/qualify` writes the lead's status whatever it is now. A late job would overwrite `DO_NOT_CALL`, or a follow-up someone scheduled.
- `assertWithinQuota(org, "aiToken")` compares no token limit, so it can't be used for criterion 3.
- `meterAndCharge` for tokens runs after the request and records nothing when the limit would be passed. An organisation just under its limit
  would then pass a check for ever, each time with a paid Gemini request whose result is thrown away.

### 1. Approach

Nine small PRs. The first five switch nothing on: the guard test, the webhook destination check, the checks before Gemini, the off-switches, and a
follow-up worker that is safe to repeat. Then four change the ids. No schema change, `shared/src` change, dependency or compose change.

**BullMQ, in the installed version**
- `classes/job.js:1031-1040`: an id is refused if it contains `:` without having exactly three parts, or is an integer. The next major version is
  announced to refuse every `:`. `classes/queue.js:189` also refuses `0` and `0:…`.
- `scripts/addStandardJob-9.js`: an `add` whose id is still stored does nothing and reports no error. That check comes before `deduplication`.
- `deduplication: { id }` without `ttl`: the key is set with `NX`. A second `add` stores nothing and returns the id of the first job. The key goes
  when that job completes or fails **for good** (`moveToFinished-14.js:504-519`), so it holds through retries and a stall.
- A stalled job (its process died) is run again once, even with `attempts: 1`, and `job.stalledCounter` is then 1 (`moveStalledJobsToWait-8.js`).

**Ids.** Use `-` between the parts, and `value.replace(/:/g, "-")` on each value that isn't our own cuid, as `coldEmailInbound.ts:103` does. Pool
organisations have ids like `pool::415_…`. No shared helper: that would touch every service for one line.

### 2. Changes by owner

**PR 1: guard test** · qa · `tests/job-ids.test.ts`, `tests/_helpers/bullmq-accepts.ts`
- Reads `services/*/src`, `shared/src` and `bundles/*/src` with the TypeScript parser, as `tests/crash-guard.test.ts` does. Reports each `jobId`
  property and each `deduplication.id` whose text contains `:`, also through a variable or shorthand (`{ jobId, delay }`).
  It looks at the fixed text of a template only: `coldEmailInbound.ts:103` has a `:` inside `replace(/:/g, …)` and is fine.
- Holds an exact list of file and text: `rotate-pool:weekly` and `reputation-scan:daily` for good; the 8 ids that PRs 6 to 9 fix; the 9 that
  wait for CAL-169. A new id fails, and so does an entry that no longer matches, so each PR has to remove its own. 2 + 9 = 11 are left at the end.
- `acceptedByBullMQ(opts)` calls the real `new Job(stub, …).validateOptions(…)`, without Redis. PRs 6 to 9 use it on the options each route
  really passes.
- *Fails on today's code:* with only the two permanent entries, the guard lists 17 places. Show that once in the PR.

**PR 2: webhook destination** · backend-dev, crm-service · new `src/lib/publicPost.ts`, `src/workers/webhookDeliveryWorker.ts`
- `postPublic(url, { headers, body })` uses `node:https`, because Node's `fetch` takes no address check without the `undici` package. It never
  follows redirects. `agent: false`, so no connection is reused. `AbortSignal.timeout(10_000)` covers the answer's body too; today a slow body
  can hold a worker for ever. Reading stops after 1000 characters.
- **The check is in the `lookup` option.** It resolves all addresses, refuses if **any** is not public, and hands exactly those checked to the
  connection. There is no second lookup, so a DNS change can't get in between. Node calls it with `all: true` (run); support both forms.
- **Node skips `lookup` for a literal address**, so check `URL.hostname` first: strip `[ ]` and a final dot, and refuse a name without a dot.
  `new URL` already turns `127.1`, `0x7f000001` and `2130706433` into `127.0.0.1` (run).
- **Public** means, with `net.BlockList` (run on 23 addresses):
  - IPv4: not in 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.0.2/24, 192.88.99/24, 192.168/16, 198.18/15, 198.51.100/24,
    203.0.113/24 or 224/3.
  - IPv6: only 2000::/3, without 2001::/23, 2001:db8::/32, 2002::/16 and 3fff::/20. That refuses `::1`, `fc00::/7`, `fe80::/10`, NAT64 and every
    IPv4-mapped address.
- `http` only when `NODE_ENV` is `development`. The address check applies there too.

| Result | Row | Retried |
|---|---|---|
| Address, name or scheme refused | `FAILED`, `destination not allowed` | no |
| 3xx | `FAILED`, `redirects are not followed`; the body isn't stored | no (today: yes) |
| DNS or connection error, timeout | `RETRYING`, then `FAILED`; only the error code is stored | yes, 3 attempts in all |
| 2xx, 4xx, 429, 5xx | as today | as today |

- Tests (qa): the address table; a name that resolves to a public and a private address; a name whose second lookup would give a private address
  (one lookup only, connects to the first); literal IPv6 and IPv4-mapped; a real local server answering 307 (one request, none to the target); a
  body that never ends. The address test and resolver are injectable parameters; one test checks that the worker passes neither.
  `orgBlocked.test.ts` stubs `fetch` and must stub `postPublic` instead.
- *Fails on today's code:* the 307 test (both servers get a request) and `https://127.0.0.1`.

**PR 3: checks before Gemini** · backend-dev, lead-service · new `src/lib/geminiGate.ts`, `src/routes/internal.ts` (`/qualify` only),
`src/services/gemini.ts` (`qualifyLead` only)
- `assertGeminiAllowed(organizationId)`, after the lead, closed-organisation and transcript checks and just before the request:
  1. Subscription with its plan; none means 429. `aiTokens` of the current `UsageRecord` (`periodStart <= now < periodEnd`) at or over
     `maxGeminiTokensPerMonth` means 429. No limit on the plan means allowed.
  2. `POST /internal/spend-cap/check` with 1 cent, the smallest amount it takes, and a 5-second limit, like `withinSpendCap` in `sweep.ts:84`.
     402 means 429. Any other answer or none means 503 `spend_cap_check_failed`.
- A 503 from this route then always means "no request was made"; the open circuit breaker already answers that. A failed database read gives 503 too.
- Record tokens with `recordUsage(org, "aiToken", n)`, which has no limit, so the next check refuses. A failed write is reported and doesn't lose the
  result. Search and filter keep `meterAndCharge` (CAL-133).
- Write score and notes always, but the status only with `updateMany` where it isn't `DO_NOT_CALL`, `CALLING`, `CALL_UNKNOWN`, `NEW`, `PENDING_RETRY`,
  `PENDING_FOLLOWUP` or `PENDING_CALL_WINDOW`, scoped by `organizationId`. The demo's lead is `NEW`; the demo route sets its status itself.
- Tests: each refusal makes 0 Gemini requests and leaves the lead as it was; at the limit, just under, and unlimited; the request that passes the
  limit is recorded and the next refused; `PAST_DUE` still works; another organisation's lead gives 404 and touches neither usage nor cap.
  `orgDeletion.test.ts` needs `recordUsage` and a stub for the cap.
- *Fails on today's code:* every refusal test (Gemini is called once), and the `DO_NOT_CALL` one.

**PR 4: off-switches** · backend-dev, notification-service · new `src/lib/marketingSwitches.ts`, `src/middleware/campaignsUnavailable.ts`,
`src/workers/emailCampaignWorker.ts`, `src/workers/emailAutomationWorker.ts`, `src/routes/emailMarketing.ts` (automations)
- `EMAIL_CAMPAIGNS_ENABLED: boolean = false` and `EMAIL_AUTOMATIONS_ENABLED: boolean = false`. Constants, not settings; the comment names CAL-127,
  CAL-157 and CAL-169. The `: boolean` keeps the code behind them compiled, as for `UNKNOWN_KEEPS_UNIT` in `shared/src/claims`.
- The middleware uses the first. `emailCampaignDispatch` and `emailCampaignBatch` return on their first line: no read, write or requeue.
- `enqueueAutomationRun` returns before its query, and `emailAutomationTick` on its first line. Old rows stay as they are.
- 409 `{ error: "email_automations_unavailable", explanation: "Email automations aren't available yet." }`, with nothing changed, when an automation is
  switched on: `PATCH /automations/:id/activate`, **and** `active: true` in `POST /automations` and `PATCH /automations/:id`. Switching off, drafts and
  editing still work.
- frontend-dev, same PR: `src/app/actions/email-marketing.ts` (the three automation actions through `explained()`), and `automations/list.tsx`
  and `automations/new/builder.tsx`: show the explanation. Otherwise the customer sees the error code.
- Tests: each function with the switch off and rows `SENDING`, `SCHEDULED`, `RUNNING`: no send, no row changed, nothing queued. Each of the three
  ways to switch on. Five files that run these workers (`orgBlocked`, `orgDeletion`, `senderAddress`, `tenantWrites`, `testSendAndAutomation`) must
  mock both switches to `true`, so that they keep testing the code behind them.
- *Fails on today's code:* dispatch of a `SENDING` campaign queues batches; `activate` answers 200.

**PR 5: follow-up worker safe to repeat** · backend-dev, campaign-service · `src/workers/callCompletedWorker.ts` · needs CAL-081, 165, 171 on `main`
- **Once per call.** Before `/internal/qualify`, one `claimStep` with `stepKey: "after-call:<callLogId>"`, `channel: "EMAIL"`, `units: 0`,
  `destination`: the admin's address or `""`, `leadId`, and **no** `campaignId`, so that the check for duplicate numbers never sees it. One claim
  covers the request and the email. It lasts after Redis has forgotten the job, and needs no migration.

| `/internal/qualify` | Claim | Job |
|---|---|---|
| 2xx | `markAccepted` with the step key as `vendorId` | goes on, email if due |
| 503: no request was made | `releaseStep` | throws; tried again (PR 9: 3 attempts) |
| 400, 404, 409, 429 | `releaseStep` | goes on, no email |
| 500, timeout (60 s) or lost connection | kept; the sweep marks it `UNKNOWN` | goes on, not repeated (D-012) |

- Claim refused: no request, no email, the rest runs. A crash after the claim means no summary for that call, never two.
- `LEAD_SERVICE_URL` not set, as in production today: skip **before** claiming and log one line. Otherwise every call would use up its claim.
- Everything after the request (milestone, summary, admin lookup, email) is caught and reported. No email for a lead with `doNotCall`.
- **Retries per number** (CAL-171 review 3). In one transaction, with the campaign row locked as in `callClaim.ts:123`: take the `destination` of this
  attempt; count the campaign's `CALL` attempts to it that aren't `RELEASED`; re-arm only if `max(callAttempts, count) <= maxRetryAttempts` and no
  other lead with an attempt to that number is waiting or `CALLING`. Otherwise it stays `CALLED`. A call someone schedules by hand still goes out.
- Tests: the same job twice, at once, and with an empty queue: 1 request, 1 email (mock score 90); "ended" without a transcript, then the report: 1;
  each row of the table; an email or progress failure doesn't throw; twins with a maximum of 1 get one re-arm, also at once; another
  organisation's or campaign's calls to that number don't count.
- *Fails on today's code:* the repeated job (2 requests, 2 emails) and the twins (both re-armed).

**PR 6: webhook delivery on, crm** · backend-dev, crm-service · `src/routes/webhooks.ts:351,385` · needs PR 2
- Id `delivery-<row id>`. If `add` fails: row `FAILED` with `could not be queued`, answer 503, no audit row for a delivery.
- Tests: the options of both buttons pass `acceptedByBullMQ`; a failed `add`; another organisation's webhook gives 404 and queues nothing.
- *Fails on today's code:* both ids are rejected.

**PR 7: webhook delivery on, email events** · backend-dev, notification-service · `src/lib/webhookEmit.ts` · needs PR 2
- Id `delivery-<row id>`. Catch per webhook: a failed one becomes `FAILED` and the others still get theirs.
- *Fails on today's code:* with two webhooks and real validation, 1 row and 0 jobs instead of 2 and 2.

**PR 8: numbers** · backend-dev, calling-service · `src/routes/internal.ts` (`/numbers/*`), `src/workers/numbersWorker.ts`
- `provision`: no `jobId`; `{ deduplication: { id: "provision-<org>" }, attempts: 1 }`. A second request gets 202 with the first job's id.
- Worker: `job.stalledCounter > 0` throws `UnrecoverableError` before anything else. Without it, a process that dies between the purchase and the
  save buys a second number. The message asks to look for an unassigned number at Vapi.
- `release-<org>-<ts>` and `rotate-one-<id>-<ts>` (two places). The two repeat ids stay, or the old schedules would run beside the new ones.
- On failure: the job stays in the admin's list of failed jobs, nothing is bought again by itself, and a new request runs. "Retry" on that list
  can buy again; that is an operator's decision.
- Tests: options pass `acceptedByBullMQ`, also for `pool::415_x`; a save that fails after the purchase gives 1 purchase; a stalled job gives 0;
  `SUSPENDED`, `CANCELED`, unknown and an active number give 0. Release of the key after failure needs a real Redis: a check in
  `tests/integration/`, run in a throwaway container.
- *Fails on today's code:* the `provision` id is rejected; the stalled job buys.

**PR 9: call follow-up on** · backend-dev, calling-service · `src/routes/webhook.ts:340` · needs PRs 3 and 5; merge before CAL-088
- Id `callCompleted-<call id>-report` for `end-of-call-report`, else `callCompleted-<call id>-ended`, so an early "ended" can't swallow the report.
  `attempts: 3`, exponential from 60 seconds; only a 503 in PR 5 uses them. A failed `add` is logged as today, and Vapi gets 200.
- Tests: both ids pass `acceptedByBullMQ`; "ended", then the report: two ids; the same report twice: one. `vapiWebhook.test.ts:163,175` expect the old id.
- *Fails on today's code:* the id is rejected.

### 3. Schema
None, and no change in `shared/src/**`. `ContactAttempt` comes with CAL-081's migration, which Kavinda merges.

### 4. Cross-cutting checks

| Check | Where |
|---|---|
| Tenant scoping | PR 3 (status update, usage), PR 5 (every query by the lead's own organisation), PR 6 (unchanged) |
| Quota and spend cap | PR 3. PR 8: no cap, as the spec says; one attempt and one job at a time instead |
| `getSecret()` | Unchanged; no new vendor key |
| DNC, consent, calling hours | Not touched. PR 5 can only make fewer retries; each still passes the claim and every check in calling-service |
| Webhook signatures | Vapi's check unchanged; ours to customers unchanged |
| Audit log | Unchanged |
| Logs | No phone number, email address, step key, webhook URL or answer body |

### 5. What starts to run in production

**Now, when each PR is deployed**

| PR | Starts | Cost, recipient |
|---|---|---|
| 1 to 5 | Nothing | n/a |
| 6 | A signed POST when a customer's admin presses "test" or "redeliver" | None; the customer's own URL |
| 7 | Nothing: Resend's webhook doesn't arrive until CAL-030 | n/a |
| 8 | Nothing: `edge` can't reach calling-service. **It starts when CAL-069 sets `CALLING_SERVICE_URL` there:** a number at the end of signup, for an organisation with a payment method | Monthly, paid by us. We assume $2 (`VAPI_NUMBER_MONTHLY_CENTS`); check Vapi's price |
| 9 | Nothing: Vapi's webhook gets 401 | n/a |

**After CAL-088 lets Vapi's webhook through**

| Starts | Cost, recipient |
|---|---|
| **More calls.** Leads not reached become due again. Nothing dials at once: someone presses Start or "Run follow-ups", but due retries that Start finds outside calling hours are called later by the sweep | Vapi minutes, the customer's call allowance; prospects, up to the campaign's maximum |
| Gemini qualification: **still nothing**, because `core` has no `LEAD_SERVICE_URL`. Once it is set, one request per finished call with a transcript | A fraction of a cent (D-003); 1 cent of the customer's spend cap |
| Admin email: **nothing**, even then (score 1 to 10 against 60) | Would go to the organisation's first admin, at most one per call |
| Customer webhooks | Nothing new: only email events are ever emitted. `CALL_COMPLETED`, `LEAD_QUALIFIED` and `DEAL_WON` can be chosen, but nothing sends them |
| Progress on the campaign page | None |

**CAL-088 itself starts work this item doesn't cover:** embeddings of every transcript (`transcriptRag.ts`, up to 25 Gemini requests a call), daily
scorecards and coaching digests, all without a quota or spend-cap check (CAL-085 covers coaching, CAL-133 only metering). Fix before CAL-088.

**Old work:** a rejected job was never stored, and no consumer scans the tables, so nothing old starts. Jobs stored under old ids (`release`,
`rotate-one`) just finish. No backfill.

### 6. Risks and rollback
- **A customer's webhook reaches an internal service.** PR 2 merges first and gets its own security review.
- **A number is bought and lost** if the process dies before saving it. Not bought twice; found by hand at Vapi.
- **A long campaign delays follow-up**, as both use one queue with 2 workers. Late, never early.
- **Billing down for longer than about three minutes:** calls ending then get no summary. Preferred to an unchecked request.
- **Rollback:** revert 6 to 9 one by one; the old id is rejected again, so that work stops. Never revert 2 while 6 or 7 is live, or 3 or 5 while 9 is.
  Jobs already queued still run after a revert.

### 7. Order
1 first. Then 2, 3 and 4 in parallel, from `main`. 5 once CAL-081, 164, 165 and 171 are on `main`. 6 and 7 after 2. 8 any time after 1. 9 after 3
and 5. Then CAL-088 with CAL-096. PRs 1 to 5 can be merged under D-010; 6, 8 and 9 wait for questions 1, 2 and 4.

### 8. Questions for Kavinda
1. **May finished calls get their follow-up (PR 9, active with CAL-088)?** People who didn't answer can then be called again, up to the campaign's
   maximum. *Recommended: yes.*
2. **May signup buy a phone number (PR 8, active with CAL-069)?** *Recommended: yes; check Vapi's monthly price first.*
3. **Should admins get an email for a qualified lead?** Today's condition can never be met. *Recommended: not in this item. File it, and send at a
   score above 6, which is what "qualified" already means.*
4. **May customers' webhooks be delivered (PR 6)?** *Recommended: yes, after the security review of PR 2.*
5. **May the cold, campaign and automation ids move to CAL-169?** *Recommended: yes. All three are off, and a new id is only safe with the claim.*

### 9. For the product-owner to file
- Quota and spend cap before transcript embeddings and scorecards; needed before CAL-088 (High).
- `LEAD_SERVICE_URL` in `core` and `io`, `CALLING_SERVICE_URL` in `edge`: add to CAL-069.
- The admin email's score (question 3). Webhook events that are offered but never sent. Qualification overwrites the customer's own lead notes.
- `TenantProvisioning` never becomes `READY` or `FAILED`; `rotate-one` can buy up to five times.
- CAL-169 and CAL-157 no longer come before CAL-037; add criterion 12 and the 9 ids to CAL-169.

## Log
- 2026-12-25 product-owner: spec written
- 2026-12-25 architect: technical plan written; spec checked against 9312f03; criterion 12 and the email ids proposed for CAL-169
- 2026-12-25 main session: plan accepted, with criterion 12 and the 9 email ids moved to CAL-169 (all off today; a new id is only safe with its claim). PRs 1 to 4 are built together on `cal-037-checks`, because they touch separate services and switch nothing on; PR 5 follows CAL-081 and PR #53. PRs 6, 8 and 9 wait for questions 1, 2 and 4
- 2026-12-25 backend-dev, main session: PRs 1 to 4 built on `cal-037-checks`. Differences from the plan: qualification sets the lead's status only from a list of four statuses, so a status added later is protected; webhook URLs with credentials or a port below 1024 other than the scheme's own are refused
- 2026-12-25 main session: added CAL-175. The spend-cap check had no row lock: on Postgres, 20 checks at once against a cap of 10 cents all passed and 1 was counted. With the lock 10 pass and 10 are counted
- 2026-12-25 backend-dev: PR 5 built. A refused connection counts as "no request was made", like a 503. If both leads with one number have already been called, a maximum of 1 gives no retry; the plan's rule says so, its test text didn't. On Postgres: 8 identical jobs at once gave 1 request, 30 pairs of leads one retry each, and 100 rounds beside the real call claim no deadlock
- 2026-12-26 main session: parts 6, 7 and 9 built (approved in D-016, items 3 and 5). Webhook names are now looked up with a DNS resolver of
  their own instead of Node's four shared threads. Left: part 8 (numbers), after the check of Vapi's price
