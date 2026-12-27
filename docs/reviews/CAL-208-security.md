# CAL-208 security review: demo calls

Branch `cal-208-demo-call`, commit 1926dd0 against origin/main. Reviewer: security-reviewer, 2026-12-26.
Plan: `docs/plans/CAL-208-demo-call.md` with its Log.

**Verdict:** PASS WITH NOTES. Fix finding 1 before merging; finding 2 before go-live, with CAL-210. The rest can follow.

*Run* means I ran it: the real routes, claim code, webhook and circuit breaker with the tests' fake database and fake Vapi, or the
crash checks on a real Postgres. *Read* means by reading only. Nothing was tried against Vapi.

## Before merging

### 1. Medium: reading a result can stop calls for every customer
`services/calling-service/src/routes/demo.ts:335-342`, `services/calling-service/src/services/vapiClient.ts:18` and `:286`.
Each `GET /demo/call/:id` for a call that is still open after 30 seconds asks Vapi. Nothing limits how often, and a failed read
counts in the one circuit breaker that all customers' calls share. This includes every normal call longer than 30 seconds, not
only those whose report was lost.

*Run:*
- Five reads of one call that Vapi answered with 404, 429 or 500: another customer's demo was then refused with 503.
- After the breaker's 30-second pause, one more failed read closed calls for everybody again. So one open page can keep them closed.
- 20 requests at once for one call: 20 requests to Vapi. A call three days old is still asked for on each request, although the
  answer is already `UNKNOWN`.

*Also (read):* `endVapiCall` uses the same breaker when an event has no control address, so a spoken "stop" may then not end the
call at once. The opt-out itself is saved first.

*Compared with main:* the old polling used the same breaker, but the server made it: one loop per call, 80 reads at most. Now the
number of tabs and requests decides, up to the gateway's 120 a minute for each user.

*Fix:*
1. Give `getCall` its own `CircuitBreaker`, so that reads can never refuse a dial.
2. Ask at most once every 15 seconds or so per call, from a small map in the process. Set the time before the request, so that
   simultaneous requests share it, and remove old entries.

Tests: five failed reads, then another customer's call goes out; 20 requests at once give one read.

## Before go-live

### 2. Medium: a lost report can hide an opt-out from the next demo call
`services/calling-service/src/services/callClaim.ts:278`, `routes/demo.ts:185-191`. An accepted call that is still open after 15 minutes
no longer holds the number, and the next press doesn't ask Vapi how that call ended.

*Run:* first call accepted, no report, page closed, 16 minutes later a press. Vapi's record held a clear request to stop. The answer
was 202, a second call went out, and Vapi hadn't been asked about the first. It also needs the live transcript events to be lost.

**This isn't a regression** (see answer 5), so it needn't hold up the merge. CAL-210 as filed closes it only if its job runs before
the next press.

*Fix:* add it to CAL-210. In the POST, if the newest attempt is accepted and its call log still open, run `fetchLostResult` for it
before the claim. The dial's own opt-out check then refuses.

## Later

### 3. Low: a failure just after the result is saved loses the follow-up
`routes/demo.ts:293-315`. The row is no longer `IN_PROGRESS` after the save, so nothing comes back to it if the second `isOrgClosed` or the
process fails. *Run:* with that lookup failing once, the page shows `DONE` with `analyzing`, and no job is ever queued. If the
organisation was marked at that moment, the words stay until the next erase pass (*read*). The webhook has the same gap, but
answers 500, so its report can be sent again.

*Fix:* if the second lookup fails, treat the organisation as open and queue the job all the same. The worker checks the mark itself
(`callCompletedWorker.ts:254`), and the daily erase removes the words.

### 4. Low: an opt-out that is only in the summary is skipped by the GET
`routes/demo.ts:282` returns before `saveFinalOptOut` when a completed call has no transcript. *Run:* a summary saying that the person
doesn't want to be called again: nothing saved by the GET, saved when the same came by webhook.

*Fix:* move `saveFinalOptOut` above that return. It does nothing without words and may be repeated.

### 5. Low: the history can return words just after the deletion mark
`routes/demo.ts:78-88`. The GET for one call asks `isOrgClosed` last; `/history` doesn't. *Run:* marked while the list was being read: 200
with the transcript. The next request gets 402. Main does the same, but criterion 8 says no transcript is returned.

*Fix:* the same check before `res.json(logs)`.

### 6. Low: a press that starts nothing still takes from the spending cap
`services/api-gateway/src/index.ts:306-313`. *Read:* the gateway reserves for each POST before the service can answer "already running" or
"the same id". The service comment "nothing is dialled or charged" (`demo.ts:180`) is true for the plan's units only. Main reserves in
the same way; the page's inactive button makes it rare.

*Fix:* `placeCall` reserves for the real dial already (`vapi.ts:259`), so the gateway's reservation on `/api/demo` can go. Put it with
CAL-188.

## Answers

1. **Second call.** I found no way to one without a new, deliberate press.
   - Both requests read the same `attempt`, and the unique key lets one through. A failed dial gives its key back, so the count of
     unreleased attempts always names the next free key. Nothing deletes single attempts; only the erase of a whole organisation does.
   - *Run:* three at once with the first refused by Vapi: one request to Vapi, no unit kept. The other two got the first one's id.
   - The 15 minutes use the app's clock on both sides. Vapi's limit of 600 seconds is from the plan; I didn't check it.
   - A failure after the 8 seconds is recorded and is no unhandled rejection. Killed processes: *run*, see below.
2. **Checks.** None is lost. Blocked organisation, prompt, opt-out, consent, do-not-call rules, trial cap, hours, Vapi ready and spend cap keep
   their order. The claim then takes the quota and looks at the block, trial cap and opt-outs again in one transaction, which is
   stronger than before.
   **The chosen id** must be a UUID, and an existing row is never changed. *Run:* another organisation's id gives the same 400 as
   a badly formed one, with no lead and no call. That 400 does tell that an id is taken, but the ids are random and nothing
   more is shown. The campaign route refuses demo leads by name (`internal.ts:239`), and customers can't create or
   rename a campaign to such a name.
3. **Tenant isolation.** Every read in the POST, GET and history has the token's organisation. *Run:* a foreign id gives 404,
   without a request to Vapi and without a write. A member may do what an admin may, as planned. An operator signed in as the customer
   too; no audit row is written, as on main. A closed or blocked organisation gets 402.
4. **Deletion.** The GET checks before and after its write, and last before the answer. *Run:* marked during the read from Vapi, during the
   write or before the answer: no words kept or returned. The gaps left are findings 3 and 5.
5. **GET against webhook.** Opt-outs are saved before anything else on both paths. The unit is taken once, with the claim. Cost is set, not
   added, and a later report replaces it. The GET writes only while the row is open, and both use the same job id; the claim per
   call log stops a second qualification.
   **The old polling saved no opt-outs:** neither the old route, `fetchCallStatus` nor lead-service's qualification did. Only the webhook
   did, and still does. The new GET adds a way. What is lost compared with main: with the report lost and the page closed, the
   result and transcript aren't saved. That is CAL-210 and doesn't block the merge.
6. **Load.** Finding 1.
7. **Logs, texts, wrapper, page.** The new error lines log name and code. Neither the phone number nor the claim key is logged or sent
   back in an error, and a 500 has no error text. The `res.json` wrapper adds a fixed text to a 402 and never replaces one that is there.
   The page renders everything as text, has no active button while a call may be running, and stops asking when it is left.

## What I ran

calling-service tests 982 of 982, the worker's demo tests 14 of 14, the gateway's 3 of 3, and 10 probes in a temporary test file, now
removed. `repeat-calls.check.mjs` on a real Postgres: 52 of 52. Its build was a few minutes older than the last commit; I compared
the two, and only the 10-minute limit on `analyzing` and one summary text differ. Not run: Vapi, a browser, the frontend's typecheck
(its packages aren't installed in this worktree).

## Summary

The change does what it is for: a demo call is claimed before Vapi is asked, and neither two tabs, a lost answer nor a restart led to
a second call. No check before the dial was lost. One thing should be fixed first: the page's questions go to Vapi without a limit,
and a few failed ones stop calls for every customer. Before go-live, a call whose report was lost should be read from Vapi before
the same number is called again, because the person may have asked us to stop.

## After the review (main session)
- **1 fixed:** reads have their own circuit breakers, one for those that act on an opt-out and one for demo results. Vapi is asked
  about a call once in 15 seconds at most, and no longer after a day.
- **2 fixed here, not in CAL-210:** 15 minutes after an accepted call whose end was never reported, the POST reads it from Vapi before
  a lead is made. An opt-out in it then refuses the call. If Vapi can't be read, or says the call is running, nobody is called; if it
  no longer has the call (404), the press goes on.
- **3, 4 and 5 fixed** as proposed. **6** goes with CAL-188.

## Re-review

Commits 156c76d and 48c515c against 1926dd0. Same reviewer, 2026-12-26.

**Verdict:** PASS WITH NOTES. Findings 1 to 5 are fixed. Nothing new has to be fixed before merging; R1 is worth doing with it.

### New, all low

**R1. The read before a call can outlast the page.** `services/calling-service/src/routes/demo.ts:202`, `services/vapiClient.ts:296`. Vapi gets
15 seconds to answer (*run*), then the dial up to 8 more. The page gives up after 15, so it can't show "we couldn't check how the last
call ended" when Vapi is slow. *Read:* it says it is checking, asks for the id every 5 seconds, and after a minute shows either the
call or "no call found". The press sent again has the same id. So nobody is called twice; the customer only gets a vague answer.
*Fix:* `within(fetchLostResult(...), 5_000)`. The existing 503 then answers in time, and a late read still saves its result.

**R2. A number can stay refused for good.** `demo.ts:202-215`. Only a 404 lets the press go on. *Run, with a call 30 days old:* if Vapi
still says `queued` or `in-progress`, 409 each time; with 400, 401 or 410, 503 each time. It affects demo calls to that one number,
and refusing is the safe side. The text "is still running" is wrong by then.
*Fix:* treat 410 like 404, and after a day use the text for an uncertain call. Whether such a number may be called again
is the owner's question 1 in the plan, so don't release it by time alone.

**R3. A lead is made for an organisation marked during that read.** `demo.ts:221-257`. *Run:* nobody is called and no words are kept, but
a new lead with the name, number and address typed in is written after the mark. The gap was there before; the read makes it up to
15 seconds long. The later erase passes clear the name and address (*read*).
*Fix:* `org` is already loaded at line 221: refuse with 402 if `org.gdprDeletedAt` is set.

**R4. Presses aren't held to one read in 15 seconds, and all customers share the breaker for demo results.** `demo.ts:202`. *Run:* five presses
with failing reads, and another customer whose own last call was lost got 503. Their call to another number went out. Normal
calls, campaigns and opt-outs aren't touched, and the gateway limits presses per organisation.
*Fix:* none needed now. If it is seen, use `mayAskVapi` in the POST too and answer with the same 503.

### What was asked

1. **POST read, GET and webhook together.** Each saves the opt-out before it closes the call log, and only one can close it. *Run,* all three at
   once with a spoken opt-out: 409, no second call, one call log, one job id.
2. **Two presses in that state.** Both keep the `attempt` they read before asking Vapi, so the unique key still lets one through.
   *Run:* three presses at once gave one new call, one unit and one id. A press whose read was slow, while another had called and
   ended, got 409 "just called" and made no call.
3. **Closed organisation.** No call, words or job. See R3.
4. **Time.** See R1. The answers before the dial are quick when Vapi is.
5. **Blocked for good.** See R2. A call that ended without a transcript doesn't block: the summary is searched and the press goes on.
6. **Breakers.** Failed reads no longer refuse a dial, and polling no longer affects the reads that act on an opt-out. The dashboard
   adds up all open breakers, so the two new ones show there.
7. **The other fixes.** The limit is set before the request, so waiting pages share one read. The limit's list is cleaned up from
   1,000 entries. `/history` answers 402 if marked while it is read. A failed second check still queues the job, and the worker looks at the
   mark itself.

### What I ran

calling-service tests 992 of 992, its typecheck, the root tests 1487 of 1487, and 11 probes in a temporary test file, now removed. Not run: the
crash checks, Vapi, a browser, the frontend's typecheck.

### Summary

The fixes do what they should. A customer's open page can no longer stop other customers' calls, and an opt-out in a call whose
report was lost is found before the same number is called again. What is left are rare cases that refuse a call rather than make one too
many: a slow Vapi gives a vague message, and a call that Vapi never reports as ended keeps its number refused for demos.

### After the re-review (main session)
**R1, R2 and R3 fixed** as proposed: the read waits 5 seconds at most, 410 counts like 404, a call "still running" after a day is
refused as unknown, and nothing is written once the organisation is marked. **R4** stays: only a demo to a number whose own last
call was lost is affected, and it is refused.
