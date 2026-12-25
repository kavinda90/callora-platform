# CAL-124 — A blocked organisation stops calling and emailing

needs-approval: Q1 and Q2 below (product decisions; the build uses the safest answer until then) · type: bug, money, compliance ·
owner: architect, then backend-dev, frontend-dev, qa · services: `shared/`, calling, campaign, notification, crm, frontend ·
migration: none · new dependency: none

## Spec

**Problem.** The API answers `PAST_DUE`, `SUSPENDED` and `CANCELED` with 402, but queued and scheduled work goes on: calls, cold email, outreach,
AI scoring and number purchases. `shared/src/quota/index.ts` reads only `gdprDeletedAt`. An organisation we suspended for abuse keeps dialling, and the
customer can't stop it either, because "Cancel" answers 402 too.

**User story.** As the operator, when an organisation is blocked, it contacts nobody new within a minute, whatever was queued. As a customer who has
paid, I find my campaigns paused where they stopped, and I decide what starts again.

**"Blocked"** below means `PAST_DUE`, `SUSPENDED` or `CANCELED`. **"Deleted"** means `gdprDeletedAt` is set (CAL-070), which is stricter and doesn't change.

### The rule
One rule for all three statuses, the same as the API's. An overdue customer gets no grace period here: they can't open the app, so they couldn't
stop a campaign that kept running.

| Work | Blocked |
|---|---|
| Dialling: campaign, follow-up, outreach, demo, sandbox | Stops |
| Email to prospects: marketing, cold, outreach, automation, and the AI's follow-up email during a call | Stops |
| SMS | We send none today. A sender added later needs the same check |
| Places searches | Stop |
| Scheduled AI: scorecards, coaching digests, prompt shadow runs; paid number-reputation lookups | Stops |
| Buying a number for the organisation | Stops |
| Tenant webhooks | Stop. Each delivery is kept as `FAILED` with the reason, and "redeliver" works later |

| Must keep working | Why |
|---|---|
| Our own email: password, verification, trial, payment failed, dunning, operator sends | How a blocked customer hears from us |
| Stripe webhooks, dunning, usage reporting to Stripe, the CAL-071 billing routes | How they pay, and how we bill what was used |
| Data export and deletion, as CAL-070 and CAL-071 allow them | Legal |
| Spoken opt-outs, unsubscribe links, bounces, complaints, incoming replies | Legal (TCPA, CASL). Reply classification stays on: it is how we recognise a written opt-out |
| A call already placed: transcript, duration, cost, qualification, GHL note, booking | Bounded by the calls in progress, and it can't be redone |
| Incoming GHL events | Cost nothing, and an incoming message stops an outreach sequence |
| Releasing a number; the shared pool's numbers | Pool rows belong to placeholder organisations that are always `SUSPENDED` (`numberProvisioner.ts:69`) |
| Read-only `/api/v1` with an API key for `PAST_DUE` | As today, and as CAL-071 leaves it |
| Reports and rollups that only read our database | No vendor cost |

GHL needs no new check: everything we push comes from a signed-in route (402) or from a finished call.

### What happens to stopped work

| Work | State when blocked | Starts again |
|---|---|---|
| Call campaign | `PAUSED_QUOTA`. Leads not yet dialled keep `NEW` or `PENDING_RETRY` | "Start Calls", which takes exactly those leads |
| Due retries and follow-ups | Unchanged; they were never automatic | "Run Follow-Ups" |
| Cold or outreach sequence | `PAUSED`, also when nothing is due yet. Recipients keep their step | "Resume" |
| Marketing campaign, sending or scheduled | `PAUSED`. No recipient is marked sent or failed | "Resume", which skips everyone already mailed (CAL-119) |
| Automation run | `PAUSED` at its step. The automation stays active for new events | Nothing resumes a run today; see Follow-ups |
| Prompt shadow run | `FAILED`, `organization_blocked` | Run it again |
| Scorecards, digests, reputation checks | Skipped | Next scheduled run. A call older than 24 hours by then gets no scorecard |
| Number purchase | Refused, nothing bought | The next Stripe event, or an operator's retry |

Each paused campaign and sequence, and each organisation with paused runs, gets one audit row, so nothing stops without a trace.

**`PAUSED_QUOTA` today.** The worker sets it when the quota runs out and ends the job. Nothing ever reads it, so nothing restarts it, not even a new
month. But **the page shows no Start button for it** (`frontend/src/components/campaign-controls.tsx:125-129`), so the customer is stuck. This
item adds the button. The text on the page is the raw value "PAUSED_QUOTA"; it becomes "Paused".

### Acceptance criteria
1. For each blocked status, no request reaches Vapi, Resend, SMTP (to a prospect), Places or Gemini from work that was queued or scheduled before the
   block, except for the "must keep working" rows. With `ACTIVE`, `TRIAL` and `PAUSED_NO_CREDIT` the same input still sends the request.
2. A running campaign stops before its next dial. The campaign is `PAUSED_QUOTA`, no undialled lead changes status, and no usage is added.
3. Within one tick (60 s) every `RUNNING` cold and outreach sequence, every `SENDING` or `SCHEDULED` marketing campaign and every `RUNNING` automation run of a blocked
   organisation is paused. Other organisations' rows are unchanged, and their due mail still goes out when a blocked organisation has more than 250 due recipients.
4. No stopped recipient has a sent, skipped or failed row, or an advanced step.
5. No job of a blocked organisation is queued again, and no spend cap is reserved for it.
6. When the organisation becomes `ACTIVE` again, nothing in criterion 3 and no paused campaign sends or dials until a user presses the button. Then only people not yet contacted are.
7. Usage from work already done is recorded in full: Places results, Gemini tokens, and the duration and cost of a call that ends after the block.
8. Usage of a blocked organisation is still reported to Stripe, and every Stripe event is handled as today.
9. Password, verification, payment-failed and dunning email, and an operator's send, still go out for each blocked status.
10. A spoken opt-out, unsubscribe link, bounce, complaint and cold reply during the block are recorded as for an active organisation.
11. No number is bought for a blocked organisation, from the queue or directly. Releasing one works. A customer who has just paid still gets one.
12. A tenant webhook delivery makes no request and ends `FAILED` with a reason. Redelivering after the block works.
13. If the status can't be read, the work stops and nothing is marked as sent.
14. A deleted organisation behaves exactly as today: the CAL-070 tests pass unchanged.
15. "Start Calls" is shown for a `PAUSED_QUOTA` campaign.
16. No migration, no new dependency. Typecheck and `npm run test:all` pass.

**Out of scope:** postponed calls and calling hours (CAL-081, CAL-090), ending live calls (Q2), cancelling at Stripe (CAL-125), a quota message on the campaign page.

## Technical plan

Read from the code in this worktree (`origin/main` at ee81a99). Line numbers are from there. What was run is listed at the end.

### Approach
Add the status to the two shared functions that already read the organisation, but only where they run **before** the work. A new `isOrgBlocked` replaces
`isOrgClosed` at the places that start work; `isOrgClosed` itself doesn't change. Once a minute notification-service pauses everything a blocked organisation has running,
so its rows neither loop nor crowd out other customers. `campaignWorker` already pauses when either check refuses, so dialling needs very little new code.

**Sign-off (CLAUDE.md §6): I approve this change in `shared/src/quota/index.ts`.** It affects every service, so all three bundle images are rebuilt.

### 1. Where the check goes

| Option | Verdict |
|---|---|
| In `isOrgClosed` | **No.** It decides whether to cancel a new Stripe subscription and drop transcripts and replies. An overdue customer who paid would have the subscription cancelled (`billing.ts:400`, `:471`), and usage would no longer be billed (`stripe.ts:367`) |
| In `meterAndCharge` for every kind | **No.** Places and Gemini are metered after the vendor has answered, so real usage would go unrecorded. `API_CALL` would close `/api/v1` to `PAST_DUE` |
| In `assertWithinQuota`, and in `meterAndCharge` for the kinds that are charged before the work | **Yes.** Both callers of the first run before the work. `VAPI_CALL` and `EMAIL` are always charged just before dialling or sending |
| A new `isOrgBlocked` | **Yes**, for work that has no charge before it |

```ts
// shared/src/quota/index.ts
export async function isOrgBlocked(organizationId: string): Promise<boolean>;        // blocked, deleted or unknown; throws if the lookup fails
export async function findBlockedOrgs(ids: string[]): Promise<Set<string>>;          // the same rule for many, one query; empty input: no query
export async function meterAndCharge(organizationId, kind, units, opts?: { evenIfBlocked?: boolean }): Promise<void>;
// QuotaError and QuotaExceededError gain: readonly blocked: boolean (default false)
```
- The statuses live in one `Record<OrgStatus, boolean>` typed on the **Prisma** enum, so a new status doesn't compile until someone decides. (`OrgStatus` in `shared/src/types` lacks `PAUSED_NO_CREDIT`; use the generated type.) `PAUSED_NO_CREDIT` is
  not blocked: nothing sets it, and the API lets it through.
- In `meterAndCharge`, a second table typed `Record<MeterKind, "before" | "after">` says when each kind is charged: `VAPI_CALL` and `EMAIL` before, `PLACES`, `GEMINI_TOKEN`, `API_CALL` and `VAPI_SPEND_CENTS` after. "Before" kinds
  refuse a blocked organisation with `QuotaExceededError(kind, 0, 0, units)` and `blocked: true`. A deleted organisation is refused for every kind, as today, also with `blocked: true`.
- `assertWithinQuota` throws `QuotaError("Organization is blocked", 402)` with `blocked: true`.
- `evenIfBlocked` is for our own email only, on one route: `/internal/send-email`. It never lifts the refusal for a deleted organisation.
- Both functions read the status in the subscription query they already make.

**So that new code can't forget it:** any new call or email that is metered is covered by default. For the rest, a test lists every file that contacts a paid vendor or a prospect, with the check that covers it, and fails on a file that isn't listed (test 2).

### 2. Every current caller
No bundle calls any of these functions; the bundles only mount the services. "Today" is for a blocked, not deleted, organisation.

**`assertWithinQuota`** (2)

| Caller | Today | After |
|---|---|---|
| `campaign/workers/campaignWorker.ts:84`, before each lead | Dials | `PAUSED_QUOTA`, job ends |
| `lead/routes/internal.ts:148`, before a Places search | Searches | 402, no search |

**`meterAndCharge`** (15 calls)

| Caller | When | Today | After |
|---|---|---|---|
| `calling/services/vapi.ts:336` `VAPI_CALL` | before | Dials | Refused, 429 to the caller. The last check before Vapi |
| `notification/workers/coldSendWorker.ts:183` `EMAIL` | before | Sends | Refused. **Change the handler:** when `blocked`, pause the sequence and write no `SKIPPED` row |
| `notification/workers/coldSendAdhoc.ts:170` `EMAIL` | before | Sends | Refused; the recipient waits 5 minutes and the next tick pauses the sequence |
| `notification/workers/emailCampaignWorker.ts:176` `EMAIL` | before | Sends | Refused. **Trap:** the handler marks the campaign and up to 100 people `FAILED`, and a failed campaign can't be resumed. When `blocked`: `PAUSED`, no rows |
| `notification/lib/email.ts:129` `EMAIL`, automations | before | Sends | Refused. **Trap:** it returns quietly and the automation moves on as if it had sent. When `blocked`: throw |
| `notification/routes/send.ts:111` `EMAIL`, our own mail | before | Sends | **Trap:** dunning (`dunningWorker.ts:196`) and operator sends pass an organisation, so they would be skipped. Pass `evenIfBlocked` |
| `lead/services/places.ts:92` `PLACES` | after | Recorded | Same |
| `lead/services/gemini.ts:72`, `:129`, `:183`; `leadScorer.ts:137` (nobody calls it) `GEMINI_TOKEN` | after | Recorded | Same |
| `notification/lib/coldEmailAi.ts:83`, `:152` `GEMINI_TOKEN` | after | Recorded | Same |
| `lead/middleware/apiKeyAuth.ts:118`, `:160` `API_CALL` | request | `SUSPENDED` and `CANCELED` get 402 earlier; a `PAST_DUE` key works | Same |

**`isOrgClosed`**: change to `isOrgBlocked`

| Caller | Today | After |
|---|---|---|
| `calling/services/vapi.ts:301`, start of a dial | Dials, sandbox too | Refused before any other work |
| `calling/services/numberReputation.ts:127` | Paid lookups | Skipped |
| `calling/services/promptShadow.ts:149` | Sends transcripts to Gemini | Stops; `FAILED`, not a `COMPLETED` partial result. Keep `isOrgClosed`'s outcome for a deleted one |
| `campaign/workers/coachingDigestWorker.ts:147`, `:168` | The list already holds only `TRIAL` and `ACTIVE`; a block during the run is missed | Stops |
| `campaign/workers/scorecardWorker.ts:33`, and the list at `:20` | Scores | Skipped. The list needs the status too, or blocked rows fill its 500 |
| `notification/workers/coldSendWorker.ts:85` | Sends | Sequence `PAUSED`, nothing stored |
| `notification/workers/emailCampaignWorker.ts:116`, `:167` | Sends | `PAUSED`. The `return` alone would leave a campaign `SENDING` for ever |

**`isOrgClosed`**: leave alone

| Caller | Why |
|---|---|
| `billing/routes/billing.ts:400`, `:414`, `:471`, `:482`, `:514`, `:553`, `:599` | Stripe events. `true` cancels the subscription or drops the event |
| `billing/services/stripe.ts:367` | Usage and number rental must be billed |
| `billing/workers/dunningWorker.ts:79` | `true` closes the row; dunning works on overdue customers |
| `calling/routes/webhook.ts:211`, `routes/demo.ts:136`, `services/vapi.ts:505` | `true` throws the transcript away |
| `calling/services/callSignals.ts:172` | `true` stores less; the opt-out itself is recorded either way |
| `calling/services/callTools.ts:66` | Tools of a call in progress. Only the follow-up email gets a check, section 3 |
| `calling/routes/callConfig.ts:53`, `crm/routes/ghlPublic.ts:49` | Finishing a calendar or GHL connection contacts nobody |
| `crm/routes/ghlPublic.ts:136` | Incoming GHL events, including replies |
| `notification/routes/coldEmailInbound.ts:201`, `workers/coldReplyWorker.ts:67` | `true` drops the reply, and with it a written opt-out |
| `notification/lib/email.ts:96`, `routes/send.ts:97` | Deletion only. The meter call after it does the rest |
| `lead/routes/internal.ts:56` (`/qualify`) | Only runs on a call that took place |

### 3. Paths that check neither, or too late

| Path | Problem | Fix |
|---|---|---|
| `outreachOrchestratorWorker.ts:84` | Once dialling is refused, it tries again every 5 minutes for ever, fills the batch of 250, **reserves spend cap for each refused email** (`coldSendAdhoc.ts:165` runs before the meter), and **starts by itself when the customer pays** | Section 4 |
| `coldSequenceTickWorker.ts:28` | Queues a job a minute per recipient. A job that finds the organisation blocked keeps its id for up to 7 days, so after a resume that step is not queued again until then | Section 4: pause before queuing |
| `emailAutomationWorker.ts:22` | No check of its own. Steps advance without an email | `isOrgBlocked` first: run `PAUSED` |
| `emailCampaignWorker.ts:117` | A paused campaign's dispatch queues itself again every 30 s, for ever | Blocked is checked before it and ends the job, as for a deleted one |
| `calling/routes/internal.ts:379` (`/outreach-call`) | Creates a stub lead before the dial is refused | Read `status` in the same query and refuse first |
| `callTools.ts:467` (`send_followup_email`) | Sends a prospect an email **without an organisation id**, so no meter, quota or suppression check | `isOrgBlocked` in this one tool: "Unable to send". Suppression: Follow-ups |
| `numberProvisioner.ts:140` | Reads only the deletion mark | Also refuse by status, with BullMQ's `UnrecoverableError`, so the job isn't retried into a later payment |
| `webhookDeliveryWorker.ts:35` | No check at all | Read the organisation in the same query. Blocked: `FAILED`, "organisation blocked", no request |
| `campaign/workers/index.ts:23` | A job refused a slot queues itself again without a check. A leaked slot (CAL-081, decision 6) makes that endless | Check **before** `acquireSlot`: `PAUSED_QUOTA`, job ends |

Looked at and fine: `callCompletedWorker.ts:84` reads only the deletion mark, which is right for a finished call. Trial expiry, anomaly check, cost, margin, cohort, prompt promotion and warm-up jobs contact no prospect. `scoreLead` and
`enrichLead` after a search are at most one page of results, and otherwise need a signed-in route. The follow-up loop (`campaigns.ts:500`) gets 429 for every remaining lead and leaves each one due.

### 4. Pausing in notification-service
New `lib/pauseBlockedOrgs.ts`, called at the start of both 60-second ticks (`coldSequenceTick`, `outreachTick`), before they look for due rows.
1. Distinct organisations of `RUNNING` cold and outreach sequences; `findBlockedOrgs`; `updateMany` those sequences to `PAUSED`, with `status: "RUNNING"` in the condition. The hidden `__outreach_shadow__` sequences are left out: they have no page, and the tick finds nothing due in them.
2. `EmailCampaign` in `SENDING` or `SCHEDULED`, and `EmailAutomationRun` in `RUNNING`, through their relation to the organisation: `PAUSED`. The run's `status` is text, so no migration.
3. One audit row per sequence and campaign, one per organisation for runs with the count: `actorType: SYSTEM`, action `WORK_PAUSED_ORG_BLOCKED`, ids only. Write it only if the update changed the row, so two ticks at once write one.

If it throws, the tick ends without sending and runs again a minute later. Two ticks are separate queues, so both call it and neither depends on the other.
A due-rows-only version was rejected: a sequence with its next step tomorrow would carry on by itself after a payment today.

**Why not pause everything at the moment the status changes?** The status is written in nine places in four services (Stripe sync, failed payment, trial expiry twice, dunning, anomaly check, two operator routes, deletion). A new one would forget it, and a job already loaded would still run. The check at the time of sending is needed anyway.

### 5. Campaign worker
- `workers/index.ts`: `isOrgBlocked` before `acquireSlot`.
- `campaignWorker.ts:84-94` and `:264-276`: keep the flow. Put `status: { not: "CANCELLED" }` in the update, so that a pause never replaces a cancel. When `blocked`, write the audit row and log "organisation blocked", not "quota". `/internal/call` and `/internal/outreach-call` add `blocked: true` to their 429 body; status and error code stay.
- No undialled lead is written: the 429 branch returns before the code that marks a lead `FAILED`.

### 6. Calls in progress
They run to their end. No new Vapi request is made for them. The webhook stores the result, duration and cost, the lead is qualified and its tokens are recorded, and a booking made on the call is kept. The only tool refused is the
follow-up email. A no-answer ends as `PENDING_RETRY`, which dials only when a user asks. Whether to hang up for `SUSPENDED` is Q2.

### 7. Race and cost
**Race.** The status is read at the start of the dial and again in the meter, with only the usage update, the key lookup and the request after that. A block saved in those milliseconds lets one call through per dial in flight; it counts as a call in progress. For email the gap is one batch of up to 100 (marketing),
or a few seconds when an AI opener is written (cold). Holding a lock on the organisation across a vendor request would close it, but would make a Stripe event wait for a phone call. Not worth it.
**No caching.** A cached status would dial after a suspension and refuse after a payment.

| Path | Extra queries |
|---|---|
| Per dial; per lead in the loop; per email | 0. One more column in queries already made |
| Campaign job picked up; automation tick | 1 each |
| Cold and outreach tick, once a minute each | About 5, for all customers together |
| Webhook delivery, outreach call, number purchase | 0 |

### 8. Fit with other items

| Item | Fit |
|---|---|
| **CAL-071** (unmerged) | No file in common except test files. After payment the status is `ACTIVE`, so the paused work waits for a click. Suspended stays suspended. Its own check before buying a number stays; ours in `provisionDedicated` is the second line. A pause never touches the `Organization` row, so it can't restart the 14 days. Either order |
| **CAL-081** (unmerged) | Same files: `quota/index.ts`, `vapi.ts`, `internal.ts`, `campaignWorker.ts`, `workers/index.ts`, `outreachOrchestratorWorker.ts`, `campaign-controls.tsx`. **Merge CAL-124 first**; it is smaller and has no migration. CAL-081 then must: (a) read the status inside `chargeInTx`, so the claim and the check are one transaction, and roll back with no unit and no unknown; (b) keep blocked as 429 and paused; (c) **in the sweep, set `RUNNING` campaigns of blocked organisations to `PAUSED_QUOTA`**; (d) **for a blocked organisation with due postponed leads, set the `COMPLETED` campaign to `PAUSED_QUOTA`**. Without (d) its sweep dials them by itself as soon as the customer pays |
| **CAL-037** | Merge after this. It switches on marketing, automations, webhooks and `callCompleted`. **Found on the way:** `/campaigns/:id/resume` sets `SENDING` first and then fails, because its job id is rejected (`emailMarketing.ts:373-380`); the 30-second loop is what hides it. CAL-037 must fix the id, drop the loop, and treat `SCHEDULED` like `SENDING` in the blocked check of the dispatch |
| **CAL-090** | Order before a dial: blocked, consent and do-not-call, calling hours, spend cap, meter, Vapi. The blocked check stays first, so no spend cap is reserved |
| **CAL-125, CAL-076** | Both make more organisations `CANCELED` or `PAST_DUE`. Do this first, so that they stop working when they are |

**One gap until CAL-081 (c):** a call campaign that waits in the queue for the whole block, behind other campaigns, is never seen by a check and starts after the customer pays. It was started by the customer and never stopped, but criterion 6 is not met for it. Don't go live between the two.

### 9. Changes by owner

| # | Owner | Files |
|---|---|---|
| 1 | backend-dev, `shared/`, first | `shared/src/quota/index.ts` |
| 2 | backend-dev, calling-service | `services/{vapi,callTools,numberProvisioner,numberReputation,promptShadow}.ts`, `routes/internal.ts` |
| 3 | backend-dev, campaign-service | `workers/{index,campaignWorker,scorecardWorker,coachingDigestWorker}.ts` |
| 4 | backend-dev, notification-service | `lib/pauseBlockedOrgs.ts` (new), `lib/email.ts`, `routes/send.ts`, `workers/{coldSequenceTickWorker,coldSendWorker,outreachOrchestratorWorker,emailCampaignWorker,emailAutomationWorker}.ts` |
| 5 | backend-dev, crm-service | `workers/webhookDeliveryWorker.ts` |
| 6 | frontend-dev | `components/campaign-controls.tsx`, `app/(dashboard)/campaigns/page.tsx`, `campaigns/[id]/page.tsx`: Start button and "Paused" for `PAUSED_QUOTA` |
| 7 | qa | Tests below, `tests/_stubs/callora-shared.ts`, hand-written mocks of `@callora/shared` |
| 8 | security-reviewer | `docs/reviews/CAL-124-security.md`. Focus: `evenIfBlocked`, the "leave alone" list, organisation scope of the pauses |

Paths are under each service's `src/`. lead, billing, auth, platform and analytics need no code. Nothing for db-migration or devops. Don't commit `shared/src/prisma/generated/**`.

**Order:** 1, then 2 to 6 in parallel, qa beside them, then 8. One PR: `shared` alone would send marketing batches to `FAILED` and skip dunning email.

### 10. Schema
None. Every state used exists or is a text column.

### 11. Cross-cutting checks
- **Tenant scoping:** the organisation id comes from our own rows. Every pause filters by organisation and by state.
- **`getSecret()`, webhook signatures:** unchanged.
- **Quota and spend cap:** stricter for blocked organisations, same order for the rest. No spend cap is reserved for one.
- **DNC, consent, windows, suppression:** no check is removed. Opt-outs are still written while blocked.
- **Audit:** `WORK_PAUSED_ORG_BLOCKED`, ids and counts only: no address or phone number.

### 12. Tests required (qa)
Every case runs for `PAST_DUE`, `SUSPENDED` and `CANCELED`, with **controls for `ACTIVE`, `TRIAL` and `PAUSED_NO_CREDIT`** where the request does go out. Use the real `shared/src/quota` on the fake database (`tests/_helpers/fake-org-db.ts`, as `orgDeletion.test.ts` does), not a mock that returns `true`.

1. **shared** (`tests/org-blocked-shared.test.ts`): `isOrgBlocked` for all six statuses, deleted, unknown and failed lookup. `findBlockedOrgs`: mixed, unknown, empty. `assertWithinQuota` refuses and writes nothing. `meterAndCharge` × six kinds × six statuses: "before" kinds refuse, "after" kinds record. `evenIfBlocked` records for a blocked and still refuses a deleted one.
2. **Source guard** (`tests/blocked-org-guard.test.ts`): scan `services/*/src` for calls to Vapi (create call, buy number), Resend, SMTP, Places, Gemini, the reputation vendors and tenant webhook URLs. Each file must be in a list naming its check or why it is exempt. Show that a new file fails. Also list the users of `evenIfBlocked`: one route.
3. **calling:** `/internal/call` and `/internal/outreach-call`, live and sandbox: 429 with `blocked`, no Vapi request, no unit, no stub lead. Status changes between the first check and the meter: no request. A number is refused from the queue (one attempt) and directly; release and pool rotation work; after payment it is bought. `send_followup_email` refused, `book_meeting` works. End-of-call webhook while blocked: transcript, duration and cost stored, job queued. Spoken opt-out while blocked: recorded, call ended.
4. **campaign:** blocked before pickup, at the third of five leads, and only at calling-service (429): `PAUSED_QUOTA`, two calls, three leads untouched, one audit row, no requeue even with the slot taken. A cancelled campaign stays `CANCELLED`. After `ACTIVE`: nothing dials until start, then exactly the three. Scorecard: 500 blocked calls don't hide another customer's.
5. **notification:** the tick pauses both sequence kinds, campaigns and runs, also with nothing due; 300 due recipients of a blocked organisation don't delay another's; no spend-cap request. A cold job, batch and automation tick already queued: nothing sent, no `SKIPPED` or `FAILED` row, no step advanced. Blocked between the check and the meter, for each sender. Dunning and operator sends go out; so do those without an organisation. Reply, unsubscribe, bounce and complaint recorded. After `ACTIVE`: nothing until resume, then each person once.
6. **crm:** delivery `FAILED` with a reason, no request; redeliver works later. Incoming GHL message still stops the outreach recipient.
7. **lead:** `/internal/scrape` 402 with no Places request; blocked during the search: results recorded and stored. `/internal/qualify` works and records tokens. A `PAST_DUE` API key still reads.
8. **billing** (no code change, so regression only): each Stripe event and `reportUsage` for each blocked status as on `main`; no subscription cancelled as late.
9. **Cross-tenant:** B blocked, A active, both with work of every kind: only B's rows change, and A's work goes out.
10. **Manual:** Start on a `PAUSED_QUOTA` campaign. The frontend has no test setup.

Mocks written by hand need `isOrgBlocked` or they fail with "no export". At least `trialCallCap`, `optOutNumbers`, `vendorErrorText`, `tenantWrites` (calling); `coldSendReplyTo`, `coldSendSuppression`, `senderAddress`, `tenantWrites` (notification); `campaign-worker-fire-and-forget`.

### 13. Risks and rollback
- **One failed card payment pauses everything a customer runs,** and a payment an hour later doesn't restart it. That is Q1. The blocked screen of CAL-071 could say so.
- **A wrong suspension costs the customer clicks,** one per campaign and sequence. The audit rows list them.
- **After a resume, overdue steps go out together,** within the usual window, caps and quota.
- **A cold step already queued at the block** may wait up to 7 days after a resume (section 3). Late, not lost. CAL-081 PR 2 removes the wait.
- **`meterAndCharge` is on a busy path.** Test 1 covers all kinds and statuses. A mistake in the "after" kinds would lose billing data, so they are tested first.
- **Rollback:** revert the PR. No data changes shape. Paused work stays paused, and blocked organisations with work still running start sending again, so suspend by hand or stop `core` and `io` first.

### Open questions for Kavinda

| # | Question | Recommendation | Until answered |
|---|---|---|---|
| Q1 | When a blocked customer pays or is unsuspended, should their campaigns and sequences start again by themselves? | No. The customer presses Start or Resume. Lists and prices may be weeks old, and a suspension for abuse shouldn't undo itself. Background jobs that contact nobody (scorecards, digests) do continue | No restart. A marketing campaign scheduled for a later date is paused too |
| Q2 | When we suspend an organisation for abuse, should we hang up its calls in progress? | No for overdue and cancelled. For `SUSPENDED` yes, as a separate item: it needs a new request to Vapi for each live call | Calls in progress end normally; nothing new is dialled |

### Follow-ups to file (not in this item)
- **The AI's follow-up email skips the suppression list, quota and spend cap** (`callTools.ts:483` sends no organisation id). High, legal (CASL), before go-live.
- **Call cost never reaches the Stripe meter:** nothing records `VAPI_SPEND_CENTS`, so `call_minutes` is always 0 (`usageReporterWorker.ts:116-120`). High, money. By reading.
- **Usage over the monthly limit isn't recorded** for Places and Gemini: the meter refuses after the vendor has answered (`places.ts:92`, `gemini.ts:72`). Medium, money.
- **Paused automation runs can't be resumed.** Build it with CAL-037 or CAL-127, before automations are switched on.
- Several Gemini uses are never metered (lead score, scorecards, digests, embeddings, shadow runs). Medium, money.

### Read and run
**Read:** everything above, on `main`, plus the CAL-071 and CAL-081 plans in their worktrees. **Run:** a script that compares the statuses named in each service's login check (seven name all three; auth-service leaves out `PAST_DUE`), and the installed BullMQ's id rule
applied to our seven id shapes (`dispatch:<id>`, `dispatch:<id>:resume:<time>`, `delivery:<id>`, `tick:<id>` and `provision:<id>` are rejected; `cold-send:<id>:<step>` and `tick:<id>:<step>` are accepted). No test, build, service, database or vendor was used.

## Log
- 2026-12-25 architect: spec and technical plan written
- 2026-12-25 backend-dev, main session: built and tested; follow-ups filed as CAL-131 to CAL-134
