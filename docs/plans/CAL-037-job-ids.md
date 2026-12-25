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

## Log
- 2026-12-25 product-owner: spec written
