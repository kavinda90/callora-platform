# CAL-208 — A demo call never calls the same person twice

`POST /api/demo/call` answers when the call is over, up to 6.5 minutes later (`calling-service/src/services/vapi.ts:481-505`),
and the frontend gives up after 15 seconds (`frontend/src/lib/api.ts:25`). A longer demo shows "Try Again", and that button
calls the person a second time: the demo is the only call without a claim (`vapi.ts:309-335`).

## Criteria
1. The button's request is answered within about 10 seconds, with an id. The page then asks for the result by that id.
2. Two presses, two tabs, two requests at the same moment, or a press after an unknown answer from Vapi give one call. The
   later press shows the running call instead of an error.
3. A new demo to the same number works once the first has ended. If Vapi accepted the call and we never learn how it ended, it
   works after 15 minutes. If we never learn whether Vapi took the call (`UNKNOWN`), the number stays refused for demos until
   the owner has answered question 1 (D-012).
4. The result is saved, and qualified at most once, also if a service restarts during the call or the page is closed.
5. While a call may be running, the page has no active call button and never says "try again". It stops asking when it is left.
6. An uncertain call counts as usage and isn't repeated by itself (D-012). One that Vapi refused costs no usage unit.
7. Another organisation's id, or the id of a lead that is no demo, gives 404.
8. As today: opt-out, consent, calling hours, trial cap, quota, spend cap and blocked or closed organisation are checked
   before the dial. No transcript is stored or returned after an organisation is marked for deletion. A sandbox call asks
   neither Vapi nor Gemini. Every role may start a demo, and so may an operator signed in as the customer.

## Technical plan

### Approach
The demo becomes a third kind of target for the existing `placeCall` and `claimCall` (CAL-081). `ContactAttempt` fits as it is:
**no migration**, no new setting, no new dependency, nothing in `shared/src`. The Vapi webhook already saves a demo's result
(`routes/webhook.ts:259-285`) and stops there, because the request did the rest (`:296-298`). It now queues the same
`callCompleted` job as for other calls. That job survives a restart and asks Gemini once per call, with its claim
`after-call:<callLogId>` (`callCompletedWorker.ts:112`). No timer or loop in calling-service waits for the result.

### Where this differs from the intended direction
- **"Answer as soon as the call has started" isn't enough.** `createCall` may take 30 s (`vapiClient.ts:265`), longer than the
  page waits. The request waits at most 8 s for the dial, then answers with the id while the dial goes on.
- **The id is the lead's id.** Each request makes its own lead before the claim, so the id exists even if Vapi is slow, and
  both the attempt and the call log point to it. `placeCall` needs no other return value.
- **The server's polling is removed**, not moved to the background. A call whose webhook is lost is read from Vapi by the GET.

### The claim (`services/callClaim.ts`)
- New target `{ kind: "demo"; attempt: number }`, step key `demo:<organizationId>:<E.164>:<attempt>`. The key is unique for all
  organisations, so the organisation must be in it. It holds a phone number: never log it.
- `claimDemo` is `claimOutreach` with that key: `campaignId` null, `leadAttempt` null, one unit (sandbox 0), then the trial cap
  and the second look for an opt-out that `claimCall` already does. `campaignId` must stay null: settling would otherwise
  move the lead by the number at the end of the key (`shared/src/claims/index.ts:111-122`).
- New `latestDemo(organizationId, e164)`: **one** query for the organisation's attempts with `channel: "CALL"`, `campaignId: null`,
  this `destination`, a key starting with `demo:<organizationId>:` and a state other than `RELEASED`, newest first. The index
  `[organizationId, campaignId, destination]` serves it. It returns `attempt` (how many there are) and `running` (the lead's
  id, or null).
- The newest one is **running** if it is under 15 minutes old and is `CLAIMED`, `UNKNOWN`, or `ACCEPTED` with a call log that is
  missing or still `IN_PROGRESS`. Vapi ends a call after 600 seconds by default (its API reference, read 2026-12-26).
- `latestDemo` also returns `uncertain`: the newest one is `UNKNOWN`, or `CLAIMED`, and 15 minutes old or more. The POST then
  answers 409 with an explanation, before a lead is created. One condition in one place, so that the owner's answer can lift it.
- The route reads `attempt` **before** the claim and passes it on, as campaigns do with `callAttempts`. Don't count again
  inside the claim: the second of two simultaneous requests would then count the first and get a free key. With the same
  number, the unique key lets one through. A `RELEASED` key can be claimed again, so a refused call can be retried.

### `POST /demo/call` (`routes/demo.ts`)
1. Check the body and the number as today. If `latestDemo` says one is running: `202 { id, alreadyRunning: true }`, with
   no new lead and no charge.
2. Create the campaign and lead as today, then `placeCall` with the demo target. Wait 8 s at most (`lib/within.ts`; give its
   time-out its own error class, so it can't be taken for a refusal). `Promise.race` keeps handling the dial's promise, so a
   later failure is no unhandled rejection, and `settleFailure` has recorded it.
3. Started, 8 s over, or `VapiCallError` with outcome `unknown`: `202 { id }`.
4. `CallClaimRefused`: ask `latestDemo` again. Running: `202` with that id. If not: 409 "This number was just called."
5. Refusals keep their status codes: 409 opt-out, consent, trial cap and hours; 429 quota and spend cap; 503 spend check.
   New: `VapiCallError` `unavailable` 503 and `rejected` 422, "Nobody was called" (today: 200 with `FAILED`), and
   `NumberNotProvisionedError` 409 (today: 500). **Every** refusal gets an `explanation`; the page needs it to tell a refusal
   from a lost answer. A 500 has none and no error text.

Remove `initiateCall`, `makeCall` and `pollForCompletion`. The request's own calls still finish before a shutdown; a dial that
goes on after the 8 s may be cut. Its claim is then swept to `UNKNOWN` after two minutes (`campaign-service/src/workers/sweep.ts:168`)
or accepted by Vapi's first event, whose `name` is the attempt's id (`callClaim.ts:312`).

### `GET /demo/call/:id` (new, same file)
Looks up the lead by `id`, `organizationId` from the token and `campaign.name = "__DEMO__"`, else 404. With it, the newest call
log and the attempt with `channel: "CALL"` (the qualification's claim is on the same lead, as `EMAIL`).

| Found | `state` |
|---|---|
| Call log that has ended | `DONE`, with `result` in today's shape and `analyzing` |
| Call log `IN_PROGRESS`, or attempt `CLAIMED` / `UNKNOWN`, under 15 minutes old | `IN_PROGRESS`; with an `explanation` if `UNKNOWN` |
| The same, older | `UNKNOWN`: "We couldn't find out how this call ended." |
| No attempt, lead under 60 s old | `IN_PROGRESS`: the checks before the claim are still running |
| No attempt, older; or `RELEASED` | `NOT_CALLED`: "Nobody was called." |

- **Lost webhook:** if the log is `IN_PROGRESS`, over 30 s old and not `sandbox_`, ask Vapi (`fetchCallStatus`). A failure there
  means "still in progress". Use the answer only if the call has ended and is either not `COMPLETED` or has a transcript.
  Without that, the job would run on nothing and its id would block the webhook's later one.
- **Saving it:** check `isOrgClosed`; `updateMany` where the id matches and the status is still `IN_PROGRESS`; check `isOrgClosed`
  again and write `[REDACTED]` if it is closed now, as in `webhook.ts:235-294`. If a row was changed, queue the job. A time-out is
  never written, so it can't replace a real result (CAL-100).
- **Before answering**, always ask `isOrgClosed` last: 402 and no words if closed (CAL-070).
- `analyzing` is true for a real `COMPLETED` call with a transcript whose `after-call:<callLogId>` claim is missing, `CLAIMED` or
  `RELEASED`. Once it is `ACCEPTED`, `interestScore` comes from the lead and `isQualified` is score > 6, the prompt's own rule.
  Otherwise today's neutral values, for a sandbox call always.
- `GET /history` finds its calls by the campaign's name instead of one campaign's id: two first demos at the same moment can
  make two `__DEMO__` campaigns.

### Webhook, job and sandbox
- Move the webhook's `callQueue.add` to a function in a new `services/callCompleted.ts` (not `lib/queue.ts`, which tests replace).
  The demo branch calls it for every status and returns. Still no GHL push, embedding, prompt result or outreach for a demo.
- `callCompletedWorker`, for a `__DEMO__` lead: skip the "first qualified lead" milestone and the email to the admin, and at
  the end set the lead to `CALLED` where it is `NEW`. That is after the qualification on purpose: lead-service changes only a
  `CALLED` lead to `QUALIFIED` (`lead-service/src/routes/internal.ts:34,127`), and demos don't count as qualified leads today.
  The filter also keeps `DO_NOT_CALL`, which today's code overwrites. An unanswered demo isn't re-armed: `rearmRetry` wants a
  `lead:` key (`callCompletedWorker.ts:182`).
- `simulateSandboxEndOfCall` sets a demo's lead to `CALLED`, never `QUALIFIED` / 75. It writes the row directly, so no job is queued
  and no tokens are used.

### Page (`demo/page.tsx`, `actions/demo.ts`)
- `startDemoCall` returns `{ id, alreadyRunning? } | { explanation }`; new `getDemoCall(id)`, with the id encoded in the path.
- Ask every 5 s, the next time only after the last answer (limit: 120 requests a minute per user). A failed request is
  tried again. A cleared timeout and a "left" flag stop it on unmount.
- `DONE`: show the result at once, and keep asking for the analysis while `analyzing`. The button is active again here.
- `NOT_CALLED`: explanation and "Try Again". `UNKNOWN`: explanation and "Start Another Call" (for another number, if Vapi's answer was lost: the POST then refuses).
- After 16 minutes: "We lost track of this call. Look under Recent Demo Calls." By then the server's own limit is over too.
- `startDemoCall` **throws** (time-out, 5xx): reload the history and say "We couldn't confirm that the call started. If it is
  still running, pressing the button shows it and doesn't call again." The button says "Check This Call", not "Try Again".
- `alreadyRunning`: "A demo call to this number is already running."

### Changes by owner
| Task | Role | May touch |
|---|---|---|
| A | backend-dev, calling-service | `services/calling-service/src/`: `routes/demo.ts`, `routes/webhook.ts`, `services/callClaim.ts`, `services/vapi.ts`, `services/callCompleted.ts` (new), `lib/within.ts` |
| B | backend-dev, campaign-service | `services/campaign-service/src/workers/callCompletedWorker.ts` |
| C | frontend-dev | `frontend/src/app/(dashboard)/demo/page.tsx`, `frontend/src/app/actions/demo.ts` |
| D | qa | the tests below |

B and C can run beside A: the shapes above are the contract. D follows A and B. Then the security review.

### Cross-cutting checks
- **Tenant:** `organizationId` from the token in every query of the POST and GET. The webhook takes it from the attempt.
- **Dial checks:** all stay in `prepareDial`, `assertCanDial` and `claimCall`. The quota unit is now taken with the claim.
- **Secrets, signatures, audit log:** unchanged. Starting a demo writes no audit row today either.

### Tests that must change
| File | Why |
|---|---|
| `calling-service/src/__tests__/orgClosedDial.test.ts`, demo block | It expects the result in the POST's answer. Same cases, through POST, webhook and GET. "Marked during the call: 402" moves to the GET. The two CAL-100 cases become "a time-out writes nothing" and "the webhook's result is shown". The fake timers for 3 s and 5 s go, also in the spend-cap block |
| same file, sandbox simulator (`:202`, `:341`) | Uses `initiateCall`, which goes; use `placeCall`. It then makes the call log itself |
| `tokenRevocation.test.ts` | Mocks `makeCall`, and expects 200, a `status` and today's list of queries. Now `placeCall`, 202 and `id`. Mock `lib/queue.js`. Add the GET to the refused-token cases |
| `optOutNumbers.test.ts`, `trialCallCap.test.ts` | Use `initiateCall`; move to `placeCall` with a demo target. Their Prisma mocks need the claim's calls |
| `orgClosedWebhook.test.ts:619-660` | A demo's end now queues one job; still no push or embedding |
| `optOut.test.ts` | Should pass as it is: a late opt-out rolls the claim back. If it doesn't, the code is wrong |
| `tests/crash-guard.test.ts:70` | Remove `makeCall` from the allowed callbacks; nothing has that name any more |

`crash-guard` forbids an async function given to something that drops its promise, such as `setTimeout`. The plan needs none.

### New tests
- **Claim:** two requests at once give one Vapi request, one unit and one id. A press while `CLAIMED`, `UNKNOWN` or `IN_PROGRESS`
  gives the first id, however the number is typed. After the end, or 15 minutes: a new call. After `rejected`: no unit, and a
  retry works. Another number, or another organisation with the same number, isn't held up.
- **GET:** each row of the table; organisation B gets 404 for A's id, and so does A for a normal lead's id; closed between the
  read and the answer: 402 without words; closed during the fallback's write: redacted.
- **Fallback:** the webhook saves first, the GET then changes nothing; both at once queue one job; "ended" without a
  transcript stays in progress; a sandbox id never reaches Vapi.
- **Slow Vapi:** 202 within 8 s, and a later failure is recorded and is no unhandled rejection.
- **Worker:** a demo is qualified once for two jobs, with no email, milestone or retry; the lead ends `CALLED`; `DO_NOT_CALL` stays.
- **`tests/integration/repeat-calls.check.mjs`**, real Postgres: ten demo presses at once give one request; `io` killed with the
  request held by Vapi, then a press: no second request; `io` killed during the call, then a signed end-of-call report, sent
  twice: result saved once, one `after-call:` claim. The demo route is on `io`; `ctx.api` asks `core`.
- **Page, by hand:** leaving during a call, a second tab, a lost connection.

### Risks and rollback
- **Checked in Vapi's documentation (2026-12-26):** a call lasts at most 600 seconds by default, so 15 minutes is enough. Vapi
  repeats a report after a 5xx only if a `backoffPlan` is set through its API; that is already a step in `docs/ops/DEPLOY_PROD.md`.
- The analysis waits in the queue that campaigns use, with two jobs at a time (`docker-compose.compact.yml:141`),
  so it can come late during a long run. The page shows the call's result meanwhile.
- If Redis is away when the call ends and the service then restarts, the call isn't qualified. The same is true for every call.
- A sandbox call's end is a timer in the process. After a restart it is lost and that number waits 15 minutes. No person or
  money is involved.
- A lost webhook with the page closed leaves the row `IN_PROGRESS`. Today it becomes `FAILED` after 6.5 minutes.
- Deploy `core`, `io` and the frontend together. An old page shows a broken result with the new API; reloading fixes it.
- Rollback: the previous images. The rows with `demo:` keys do no harm.

### Found, not part of this item
- "Custom Opening Line" on the demo page has no effect: the API never uses `firstMessage` (`demo.ts:86`).
- `/internal/qualify` doesn't return `sentiment`, `nextSteps` or `isQualified`, so every demo says "Neutral" and "Follow up.", and
  the "Qualified Lead" banner never showed. With this plan the banner works; the other two stay as they are.
- The email about a qualified lead needs a score of 60 (`callCompletedWorker.ts:282`), but Gemini's scores end at 10
  (`lead-service/src/services/gemini.ts:77`), so by reading it is never sent.

### Questions for the owner
1. After an uncertain call the same number can be tried again after 15 minutes, by pressing the button. D-012 says such a
   person isn't contacted again, but lets a customer decide to for a campaign lead (CAL-081). Is that right for demos too?
   Recommended: yes. Otherwise one lost answer blocks a customer's own test number for good. **Until answered: refused.**

No new legal question. That a demo assumes consent is unchanged and belongs to CAL-095.

**Answered 2026-12-27: yes (D-021).**

## Log
- 2026-12-26 architect: technical plan, by reading the code; nothing was run.
- 2026-12-26 main session: plan approved for building. Uncertain calls stay refused until the owner answers question 1;
  Vapi's call length and retries checked in its documentation.
- 2026-12-26 main session, after task C: **the page chooses the call's id** (a UUID in the POST's body, used as the lead's id). The
  same id sent again starts nothing. So a lost answer is checked through the GET, and no button after it can start a second
  call, also if the first has ended meanwhile. This replaces "Check This Call" and the "`startDemoCall` throws" line above. The
  GET's 404 and 402 and the POST's 400 carry an `explanation`.
- 2026-12-26 qa: 102 new unit tests, 4 new crash cases on a real database (52 pass), 39 deliberate mistakes in the code all caught.
  No way found to a second call without a new, deliberate press. Found and fixed: the gateway's own refusals (spending cap, call rate) had
  no `explanation`, so the page called them lost answers; `analyzing` could stay true until the page's limit, now 10 minutes after
  the call's end at most. Accepted: if the answer to an "already running" press is lost, the page says it found no call for that
  press, and a further press after the first call has ended is a new call. Filed: a lost webhook with nobody watching.
- 2026-12-26 security review: PASS WITH NOTES. Findings 1 to 5 fixed, 6 noted in CAL-188; see `docs/reviews/CAL-208-security.md`.
