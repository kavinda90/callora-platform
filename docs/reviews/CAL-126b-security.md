# CAL-126 PR (b) — security review

Branch `cal-126b-cold-email-switch` (c755313) vs `origin/main` (4cc09d4). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-126-domain-verify.md`, criteria 19 to 21.

**Verdict:** PASS WITH NOTES

While the switch is off, no cold or outreach email leaves, and no campaign or automation can start. One thing still mails any typed address: the campaign test send (finding 7, older, CAL-054).
**Before the second of PR (a) and PR (b) is merged, fix finding 1:** together they fail 7 tests, and Git doesn't show it as a conflict. **Before cold email is switched on, fix finding 6 (older):** one out-of-office reply can start repeated email without Resume, once we read reply texts (CAL-031). Nothing blocks merging this branch by itself.

## Verified by running
Changes and probes were made in a copy outside the repository, with fake keys, the tests' fake database and fake vendors. The job ids were tested with the real BullMQ 5.76.4 on a Redis that I started and stopped.

| Check | Result |
|---|---|
| `npm run test:all`, unchanged | 11 of 11 workspaces pass (notification 1062), root tests 1139 pass |
| Typecheck, notification-service and frontend | Clean |
| 25 checks removed or weakened, one at a time | 23 make a test fail, 2 don't: finding 4 |
| Scratch merge with PR (a) at 336c7aa, without the known conflict file | 7 tests fail: finding 1 |
| Job ids of campaigns and automations | See question 1 |
| Seven probes: helper sequences, left-over campaign job, automations, test send, step added during a tick, failed write, failed audit | Below |

## Answers to the questions
**1. Paths left open.** Checked by reading every caller of Resend and SMTP, every queue and every schedule.

| Path | While the switch is off |
|---|---|
| Both ticks, queued and retried `cold-send` jobs, the outreach sender | Nothing sent, stored, metered or generated. The sequence is paused |
| Launch and resume, cold and outreach with an email step | 409, nothing changed |
| Hidden helper sequences | Not paused, but nothing of theirs is queued or sent. After switch-on: finding 6 |
| Campaign send, schedule, resume | 409 whatever the switch says |
| Campaign test send | **Goes out**, to any address: finding 7 |
| Automations | Can't start: question 2 |
| The AI's email during a call | Refused since CAL-131 |
| `/internal/send-email` | Our own templates only (CAL-131). Sign-up can still misuse the welcome email (CAL-145) |

**No campaign job can be queued today: true.** Only the three routes can start a dispatch, and they are closed. Behind them BullMQ rejects their ids as well (*run*): `dispatch:<id>` for send and schedule, `dispatch:<id>:resume:<time>` for resume.
The 30-second requeue has an **accepted** id, `dispatch:<id>:<time>`, and batches have no id of their own. Both are queued only by a dispatch job that is already running, so they can't be the first. A job already in the queue would send: finding 2.

**2. Automations can't send today, but by accident.** Three things stop them:
- The only trigger in the code is "campaign complete" (`emailCampaignWorker.ts:342-347`), and no campaign can complete.
- Its job id `tick:<run>` is rejected (*run*). The run row stays `RUNNING`.
- The trigger passes no email address, so the worker sends nothing (*run*).

The worker has no check of its own: a run with an address is mailed with the switch off (*run*). The page also lets a customer turn an automation on and says "Activated", though D-012 asks for a clear message.
Smallest fix: `enqueueAutomationRun` returns before it creates a run, the worker does nothing, and turning one on answers 409 `email_automations_unavailable`, shown through `explained`. Use a constant in code, like the campaign one. It must be in before CAL-037 changes the ids: finding 8.

**3. After switch-on.** Paused work stays paused until Resume, then each person gets each step once. The branch's test shows it, and removing the pause makes it fail.
- **Deferred recipients** keep their step and time. Those already due go out after Resume, within the window and limits.
- **Jobs still in the queue** find the sequence paused, move the recipient by five minutes and end. The step check from CAL-124 stops a second send.
- **Not lost by this change.** Older: deleting a step ends the recipients waiting at it (CAL-147, filed in PR (a)), and a job that failed three times keeps its id (CAL-081).
- **Exceptions:** finding 6, and a first start with the switch already on: finding 5.

**4. Calls.** No call in a paused mixed sequence is dialled, also when the call comes before the email or the recipient has no address. Sequences with only calls launch, resume and dial as before. One small gap while a step is being added: finding 3.

**5. Other customers.** I found no customer data that can make the pause fail. It writes only a fixed status, filtered by organisation, and a failed audit row is caught (*run*). A database error does end that tick for everyone, call-only sequences included. The next tick then works (*run*). That is the plan's choice, and the safe one.
**Cost:** two extra reads per tick, so four a minute, on the two sequence tables that `pauseBlockedOrgs` already reads. No index starts with `status`, but these tables are small. Each sequence is paused once, with two writes, and none can become running again while the switch is off. Improve both together in CAL-137.

**6. Frontend.** Correct, by reading and typecheck.
- The refusal is returned as a value, so a production build doesn't hide it. Cold and outreach show it in an alert, the campaign page and wizard in a toast.
- A redirect to login isn't swallowed: `explained` passes on everything except an explained API error, and both control components still rethrow it.
- The status on the page comes from the server, and the wizard shows "Campaign sending" only after success. No refused launch looks started.
- Older, cosmetic: the campaign page and wizard don't call `unstable_rethrow`. An expired session should still go to login, with a "NEXT_REDIRECT" toast (CAL-023 review, line 49).

**7. The tests** prove the change, apart from finding 4.

## Findings from this change
**1. Medium, before the second merge: PR (a) and PR (b) fail together.** `services/notification-service/src/__tests__/domainStatus.test.ts` in PR (a), the group "a customer with a suspended domain". *Run:* 7 tests fail on the merged code because they expect cold email to go out and don't set the switch. With `COLD_EMAIL_SENDING_ENABLED=true`, all 108 tests in the file pass.
The code itself merges cleanly. Only `senderAddress.test.ts` is reported as a conflict.
Fix: set the switch in that file's `vi.hoisted` block, as `orgBlocked.test.ts` does, and run the suite after the merge.

**2. Low: a campaign job already in the queue still sends.** `services/notification-service/src/workers/emailCampaignWorker.ts:105` and `:163`. *Run:* a left-over batch of a `SENDING` campaign goes to Resend with the switch off. It would carry no unsubscribe link (CAL-127).
Nothing can create such a job today. It needs an old queue, or a later change that queues one another way.
Fix: let both functions end first while campaigns are unavailable, using the same constant as the middleware. CAL-037 and CAL-127 then have one place to open.

**3. Low: one round of calls can go out while an email step is being added.** `services/notification-service/src/workers/outreachOrchestratorWorker.ts:98-141`. The check in the loop looks only at the recipient's current step. *Run:* an email step is added after the pause while the recipient is at a call step: that call is dialled, and the next tick pauses the sequence.
It needs a launch and a new step within the same moment, because steps of a running sequence are locked. The calls still pass the checks in calling-service.
Fix: while the switch is off, add `steps: { none: { kind: "EMAIL" } }` to the sequence filter of the scan (`:102`). Not run.

**4. Low: two safeguards have no test.** *Run:* with each removed, all 1062 tests pass.
- The `return` after the pause in the cold tick (`coldSequenceTickWorker.ts:35`). It is what keeps helper sequences out of the queue while the switch is off.
- The organisation filter in `pauseOutreachSequence` (`pauseBlockedOrgs.ts:63`). The ids come from our own rows, so nothing is wrong today.

Also, the source test sees only `sendResendEmail`. It doesn't notice the campaign worker's own Resend client or a new caller of `sendEmail`; add that to CAL-137.
Fix: one test with a due recipient in a helper sequence, and one call with another organisation's id.

**5. Low: the safe order for switching on is written only in the plan.** Section 8 says to deploy with the switch off first and let one tick run. If the first start already has it on, old `RUNNING` sequences send without Resume.
Fix: put it in the go-live entry (CAL-030) or a runbook, with the variable's name and the exact value `true`.

## Older findings, with suggested backlog entries
**6. Medium, before cold email is switched on: an out-of-office reply to an outreach email sends that email again and again, without Resume.** `services/notification-service/src/workers/coldReplyWorker.ts:112-120`, with `coldSequenceTickWorker.ts:40-47` and `coldSendAdhoc.ts:69-98`.
The reply sets the hidden helper recipient to `ACTIVE`, due in 7 days. The cold tick doesn't leave helper sequences out, and the pause skips them on purpose. A helper sequence gets one more step for every email sent, with no waiting time, so the person gets all of them.

*Run:* four people were mailed, and one reply was classed as out of office while the switch was off. After switch-on and without Resume, that person got **four more emails** in six ticks, while the outreach sequence was still paused. With 500 people it would be about 500 (by reading).
It can't happen today: we don't fetch reply texts (CAL-031, parked), so no reply is classed as out of office. The cause is older, but it breaks criterion 20.
Fix: add `name: { not: SHADOW_NAME }` to the cold tick's scan. One line, and it could go into this PR.
Entry: "An out-of-office reply to an outreach email makes the cold tick send every step of the hidden helper sequence to that person, also while the outreach sequence is paused. Leave helper sequences out of the cold tick, and postpone the outreach recipient instead. Blocks CAL-031, before cold email is switched on. bug, compliance, backend-dev."

**7. Medium, already CAL-054: a campaign test send goes to any address, with the switch off.** `services/notification-service/src/routes/emailMarketing.ts:391-433`. *Run:* an address on the opt-out list gets the customer's text from our own address, with "[TEST]" in the subject. There is no limit per customer, usage count or unsubscribe link.
Criteria 10 to 18 of `docs/plans/CAL-131-prospect-email.md` fix it by allowing only the customer's own users. Do it before go-live. Until then, D-012's "campaigns stay off" isn't fully true.

**8. Low today: automations are off only by accident** (question 2). The CAL-037 spec has this as criterion 10, but its backlog row doesn't say so.
Entry, or a line on CAL-037: "Email automations stay off in code: no run is created, the worker does nothing, and turning one on answers 409 with a message. Before the job ids are fixed, D-012. compliance, backend-dev and frontend-dev."

## Not checked
- A real Postgres. The race in finding 3 and the cost of the pause were not measured there.
- A production build of the frontend, or any page in a browser.
- Real Resend, SMTP, Gemini or Vapi.
- PR (a) itself, which has its own review. I only ran it merged with this branch.
- Which BullMQ version filled any older Redis. The lockfile has had 5.76.2 or later since April 2026; I tested 5.76.4.

## Summary for the human
The switch works: while it is off, no cold or outreach email goes out, sequences with an email step are paused with their calls, and nothing starts again until the customer presses Resume. Call-only sequences go on as before. It is safe to merge. When PR (a) and this one come together, seven of PR (a)'s tests need the switch turned on first, or the build fails. Before you switch cold email on, fix the out-of-office problem (finding 6) and deploy once with the switch off. Before go-live, also limit campaign test sends to the customer's own team (CAL-054), because those still go to any address.

## After the review (main session)
- **Finding 1:** the switch is set in `domainStatus.test.ts` when PR (a) is merged in.
- **Findings 3 and 4: fixed**, with tests. The tick no longer reads recipients of a sequence that got an email step after the pause.
- **Finding 6: fixed here.** The cold tick leaves the hidden outreach helpers out, so an out-of-office reply can't send more email.
- **Findings 2 and 8:** noted on CAL-037, which must keep campaigns and automations off in the workers too, by a constant in code. **Finding 5:** noted on CAL-030, the go-live list. **Finding 7:** CAL-054.
