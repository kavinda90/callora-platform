# CAL-210 — A call whose report never arrives still gets its result

If Vapi's end-of-call report is lost, the call log stays `IN_PROGRESS` for good: a spoken opt-out isn't saved, and a campaign or
outreach call keeps no result. Only the demo page asks Vapi (`calling-service/src/routes/demo.ts:309`).

## Criteria
1. A call still open 15 minutes after its start is read from Vapi, and its result is handled as the webhook would handle it.
2. A spoken opt-out in it is saved, however old the call is, and also for a closed organisation (CAL-096).
3. The webhook, the job in two processes and the demo page may all bring the same result. Its steps then happen once.
4. A call that Vapi doesn't have any more is given up after a day and says so. While Vapi can't be read, nothing is given up.
5. Reading never stops calls, and a sandbox call is never asked for.
6. No call or email starts by itself because of a late result. A result found more than 24 hours after the call's start is
   only saved: no retry, no Gemini request, no note in GoHighLevel.
7. Kept: nothing said is stored for a closed organisation (CAL-070, CAL-106), D-012, costs set and not added, no phone number
   or transcript in the logs.

## Technical plan

### Approach
The webhook's end-of-call part (`webhook.ts:187-384`) moves to one function, `saveCallResult`. The webhook, the demo page and a new
timer use it. The timer is built like `campaign-service/src/workers/sweep.ts:173-182`. **No migration**, no new setting or
dependency, nothing in `shared/src`, and only calling-service changes, plus two lines in the io bundle that start the timer.

### Where this differs from the intended direction
- **A late result can't move an outreach sequence on.** The next step is scheduled when the call is placed, without waiting for
  the result (`notification-service/src/workers/outreachOrchestratorWorker.ts:236-247,348`). `call-result` only sets `BOOKED` or
  `STOPPED` (`outreachInternal.ts:56-76`). So a late result only stops contact, and is sent at any age.
- **"Once each" isn't enough:** one failed read would lose an opt-out. A call is asked for again, see "How often".
- **The 24-hour limit sits in calling-service, on the follow-up job**, not in `rearmRetry`. One condition then covers the retry, the
  Gemini costs and the email to the admin, and campaign-service doesn't change.

### One reader and one writer
**`lib/vapiEvent.ts`: `readResult(source)`**, for the webhook's event and for the call that `GET /call/:id` returns. Today two places map
`endedReason`, transcript, summary, duration and cost (`webhook.ts:188-226`, `vapi.ts:374-403`). It also returns the token counts and
the customer's number, checked as in `webhook.ts:67-69`. `fetchCallStatus` returns this result, or null while the call isn't
`ended`. Its sandbox branch goes: every caller filters sandbox ids first.

**`services/callResult.ts` (new): `saveCallResult(vapiCallId, result, { report })`**; `report` is true for the webhook. In this order:
1. `saveFinalOptOut`. If it throws, nothing else happens and the call stays open.
2. Read the call log with its lead's organisation and campaign name. No call log: done.
3. `isOrgClosed`; for an open one, the booking and `callOutcome`. The outreach tag is read here, before the summary replaces it.
4. **The claim:** `updateMany` where the id matches and the status is `IN_PROGRESS` or `UNKNOWN`, with status, duration and costs, and with
   the words unless closed. `count === 1` means **first**. Fields without a value stay as they are.
5. Not first: the timer and the demo page stop here. The webhook writes the same data over it, as today, because its report can
   be fuller, and goes on with the steps that are safe twice.
6. Closed: done. Otherwise `isOrgClosed` again; if closed now, `[REDACTED]` and done. If that check throws, queue the job (it checks
   the mark itself) and throw, so that the webhook answers 500 and Vapi sends it again.
7. The follow-ups below. A demo gets only the job, as today.

**`services/callResult.ts`: `fetchLostResult(log)`**, moved from `demo.ts:309-359`: read, then save. It answers `running`, `empty` or `saved`.
"Ended without a transcript" is `empty` only while the call log is under 15 minutes old. After that it is saved as it is: a busy or
failed call never gets a transcript, and would stay open for good.

### The follow-ups, and what happens twice
| Step | Today, for the same result twice | Now |
|---|---|---|
| Opt-out | safe: upsert; a marked lead is skipped (`callSignals.ts:166,212`) | unchanged |
| `callCompleted` job | safe: job id, then `after-call:` claim and `rearmRetry`'s step key (`callCompletedWorker.ts:115,185`) | 24-hour limit |
| GoHighLevel note | second one skipped only once the first is done (`crm-service/src/services/ghlSync.ts:151,216`) | first only, 24-hour limit |
| Talk-ratio alert | **a second row** (`callSignals.ts:443`) | first only |
| Transcript index | switched off (D-016); two at once would pay twice (`transcriptRag.ts:107,118`) | first only, 24-hour limit |
| Prompt outcome | **two at once count twice**: read, then written (`promptResolver.ts:179-211`) | `updateMany` where `PENDING`, count only if 1 row changed; same transaction |
| Outreach `call-result` | safe: `BOOKED` counts on a change of status only (`outreachInternal.ts:71-83`) | unchanged, at any age |

`FOLLOW_UP_WITHIN_MS` (24 hours) counts from `CallLog.createdAt`. It holds for all three callers. A report from Vapi is never that
late in normal work. The nightly scorecards look back 24 hours too, so a late result adds no costs there (`scorecardWorker.ts:18`).

### The timer (`workers/lostReports.ts`, new)
- `startLostReports()`: every 5 minutes, with `busy`, `stopping` and `unref()` as in `sweep.ts`. The callback isn't async
  (`tests/crash-guard.test.ts` forbids that); it uses `void tick().catch(report).finally(…)`. Also
  `trackWorker({ close: () => current })`, exported by shared already, so that a shutdown waits for the call being saved. The loop
  checks `stopping` before each call.
- Query: status `IN_PROGRESS`, `vapiCallId` set and not starting with `sandbox_`, `createdAt` 15 minutes old or more, not asked
  recently; newest first, 100 at most. One after the other, so no burst of requests. For all organisations, closed and blocked
  ones included: the organisation comes from the call's own lead.
- **How often:** when a call may be asked for again is kept in memory (`Map`, by call log): after an hour, or after a day once the
  call is a day old. It is set *before* asking, so that one bad call can't hold up the rest, and old entries are dropped each
  time. After a restart, or with two processes, a call is read once more. That does no harm.
- **Vapi says no** (`VapiError` with 400, 404, 410 or 422): under a day old, ask again later; older, store `UNKNOWN` where the status is
  still `IN_PROGRESS`, and count it in an error report. No job follows, and the lead stays as it is.
- **Any other failure to read** (time-out, 401, 429, 5xx, no key, breaker open) says nothing about the call: end this round and report
  once. Nothing is given up, so an outage of days loses nothing. **A failure to save** is reported, and the next call follows.
- **Still running after a day:** stays open and is asked for daily. The demo keeps refusing that number, as today.
- One log line per round with the numbers read, saved and given up. Many saved ones mean that the webhook is set up wrongly.

`CallLog.status` is a `String` (schema line 411), so `UNKNOWN` needs no migration. It isn't `FAILED`: the call was made. Nothing counts it as
answered; analytics shows it under its own name (`analytics-service/src/routes/analytics.ts:31`). A report that comes after all
still counts as the first. On the demo page it is today's state `UNKNOWN`, and the number may be called again, as today after a 404.

**Breaker:** `getCall(id, { poll: true })`, so `vapi-poll` (`vapiClient.ts:27,293`). Five refusals in a row open it for 30 seconds. The demo
page then shows "in progress", and a new demo to a number with a lost call is refused for that time. No other call is affected.

**No index:** the query reads the whole `CallLog` table every 5 minutes. That is fine for a table of launch size (inferred, not
measured). Later, an additive index on `[status, createdAt]` helps.

### What a late result sets off
| | Found within 24 hours | Found later, such as old rows at the first deploy |
|---|---|---|
| Opt-out | saved | saved |
| Campaign, no answer or voicemail | `PENDING_RETRY`, due one retry delay **from now**, within the campaign's maximum. **Nothing dials by itself:** the sweep starts only postponed leads (`sweep.ts:96,107`). Start or "Run follow-ups" does (`campaignRun.ts:28`, `followUpRun.ts:34`) | saved only; the lead stays `CALLED` |
| Campaign, talked | one Gemini qualification, on the customer's usage; email to the customer's own admin if qualified | saved only |
| Outreach | can only stop the sequence or mark it booked | the same |
| Automations, customers' webhooks | nothing: automations are off, and no call event is sent (`marketingSwitches.ts:12`; no caller found) | nothing |
| GoHighLevel | a note and a status field; the customer's own workflows there may react to it (inferred). Off in production (CAL-199) | nothing |
| Usage | no call unit: it was taken with the claim | the same |

If the person has been called again since, the old result doesn't re-arm the lead (`callCompletedWorker.ts:185`).

### Calls in state `UNKNOWN` (`ContactAttempt`): possible, not included
We send the attempt's id as the call's `name`, and `adoptVendorCall(name, id)` settles a match (`callClaim.ts:389`), after which this
timer would read the result. What is missing is a request to Vapi's list of calls; no code uses one today. To check in Vapi's
documentation first: that the list returns `name`; whether it can be filtered by name or only by time and number; paging and rate
limit; how soon a new call appears and how long calls are kept. "Not in the list" would prove nothing, so D-012 stays as it is.
It is a second kind of search with its own rules: file it separately.

### Changes by owner
| Task | Role | May touch |
|---|---|---|
| A | backend-dev, calling-service | `services/calling-service/src/`: `lib/vapiEvent.ts`, `services/callResult.ts` (new), `services/promptResolver.ts`, `services/vapi.ts`, `routes/webhook.ts`, `routes/demo.ts`, `workers/lostReports.ts` (new), `index.ts`; and `bundles/io/src/index.ts` |
| B | qa | the tests below |

**Production runs the bundle, not `index.ts`:** without the line in `bundles/io/src/index.ts` (`bootWorkers`) the timer never runs there.
A, then B, then the security review.

### Cross-cutting checks
- **Tenant:** no organisation from outside. `saveCallResult` takes it from the call log's lead. The demo routes check theirs first, as today.
- **Secrets:** the Vapi key only through `getServiceSecret`. **Signature:** unchanged, checked before `saveCallResult`.
- **Quota, spend cap:** nothing is dialled. Gemini is checked in lead-service as today. **Audit log:** none, as for the webhook.
- **Logs:** name and code of an error, call log id, counts.

### Tests that must change
| File | Why |
|---|---|
| `calling-service/src/__tests__/vapiWebhook.test.ts`, `crashGuard.test.ts` | They mock and expect `callLog.upsert`; now `updateMany`, and `update` for a repeat |
| `orgClosedWebhook.test.ts:542` | Expects `callLog.update`; now `updateMany` |
| `demoCall.test.ts` | Should pass, except where it expects "ended without a transcript" 15 minutes after the start to stay open |

### New tests
- **Once:** the timer twice at once; webhook and timer at once, each one first; the report again after the timer. One job id, one
  GoHighLevel request, one alert, one prompt count, one booking counted. Costs are equal, not doubled. The timer never overwrites the webhook.
- **Same result:** for each `endedReason`, webhook and timer store the same row and send the same outcome.
- **Opt-out:** in a call 20 minutes and 30 days old; of a closed organisation; can't be saved: stays open and is read again.
- **Closed:** before the read, and between save and second check: no words, no follow-up. Second check fails: job queued, webhook 500.
- **24 hours:** just under: job and note. Just over: neither, but opt-out, result and outreach stop. The same for a late report.
- **Asking:** not at 14 minutes, at 15 yes; no sandbox call; no second time within the hour; a 404 under a day stays open, older becomes
  `UNKNOWN`; 401, 429, 500, time-out and open breaker end the round and give nothing up; a call that always fails doesn't
  hold up the next round; a report after `UNKNOWN` counts as first; a stop signal ends the loop.
- **Tenant:** two organisations' lost calls in one round: each result, opt-out mark, job and note goes to its own.
- **Breaker:** ten failed reads, then a call still goes out. **Logs:** no number or words, also from a failing save.
- **`tests/integration/repeat-calls.check.mjs`**, real Postgres: a campaign call without a report, aged 15 minutes, two io processes: one result,
  one retry due, **no second request to Vapi's `/call`**. A second one, 2 days old: result saved, lead still `CALLED`.
- **Bundle:** `bootWorkers` starts the timer (by source, as `crash-guard` does).

### Risks and rollback
- If the process is killed between the save and the follow-ups, these are lost: no retry, no qualification. The opt-out and the
  result are safe. With the webhook, Vapi may send the report again; then all but the note and the alert are made up for.
- By the code, `GET /call/:id` has the same fields as the report; checked only against our own reading of it. Compare one real call
  before go-live, also how long Vapi keeps calls.
- First deploy: every old open call is read once, 100 at a time, and is only saved. Up to a day old, it gets its normal follow-ups.
- Rollback: the previous image. Rows with `UNKNOWN` do no harm: only `IN_PROGRESS` means open.

### Found, not part of this item
- A repeated report puts Vapi's summary back over Gemini's (`webhook.ts:264`, `callCompletedWorker.ts:283`), as today.
- A sandbox call whose process restarted stays open for good. Known from CAL-208.
- The io bundle never schedules the daily number reputation scan; only `calling-service/src/index.ts:20` does.

### Questions for the owner
1. A result that we find late, within 24 hours of the call, is treated like one that came on time: someone who didn't answer is
   due again, and is called only when the customer presses Start or "Run follow-ups", up to the campaign's maximum (D-016, 3).
   Someone who talked is qualified by Gemini once, at the usual cost. Older results are only saved. Is that right?
   Recommended: yes. **Ask before merging** (D-010). If no: `FOLLOW_UP_WITHIN_MS` becomes 15 minutes, and every result the timer finds is
   only saved.

**Answered 2026-12-27: yes (D-021).** The timer now follows the 24-hour rule too.

## Log
- 2026-12-26 architect: technical plan, by reading the code; nothing was run, and Vapi's documentation wasn't read.
- 2026-12-26 main session: plan approved for building, with one change **until the owner answers question 1**: a result that the *timer*
  finds is only saved, at any age (result, opt-out, outreach stop or booking; no job, no GoHighLevel note). One named constant in
  `lostReports.ts` or `callResult.ts` turns the 24-hour rule on for the timer too. The 24-hour rule itself holds for the webhook and
  the demo page from the start; it isn't lowered to 15 minutes, because that could cut off a report that is only a little late.
- 2026-12-26 backend-dev, task A built. Added to the plan: the timer leaves a call alone for 5 minutes after its end (`REPORT_GRACE_MS`), so
  that it doesn't take the place of a timely report; an opt-out in it is saved at once. `bundles/io/src/types.d.ts` declares the timer.
  Known and accepted: while the timer only saves, a report that comes after it gets no GoHighLevel note, and a demo that only the timer
  finds isn't analysed; many calls that Vapi no longer has are given up about five per round.
- 2026-12-26 qa: 79 new tests, 43 deliberate mistakes all caught, crash checks pass (54 cases). 95 side-by-side runs of the old and new webhook:
  a timely first report is handled the same. Two bugs found and fixed: if the second closed-organisation check fails, the save is
  now **undone** and the call stays open (instead of only queueing the job), so no words can stay, and the note and outreach result
  aren't lost; and a call that Vapi doesn't have no longer counts as a failure in the reads' breakers, so a whole batch is given
  up per round.
- 2026-12-26 security review: PASS WITH NOTES; findings 1 and 2 fixed, see `docs/reviews/CAL-210-security.md`. This replaces the lines above on
  what gives a call up (now 404 and 410 only, and never all of ten or more) and on undoing the save (now one transaction).
  For question 1: the nightly scorecards already use one Gemini request for any call of the last 24 hours that has a transcript.
