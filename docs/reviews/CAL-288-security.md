# CAL-288 security review: no live listening, no packet capture

**Verdict: PASS WITH NOTES.** It can be merged. Finding 1 needs one test call before the first call to a customer's lead.

Branch `cal-288-no-listening`, commit 13205e4, reviewed 2026-12-29 against `cal-284-call-minutes` (generated Prisma files left out).
Read: the code, and a copy of Vapi's public page for creating a call.
Run: the compliance, call claim, trial cap, opt-out and closed-customer webhook tests, 291 in 5 files, all pass, and the type check of calling-service, clean. The full suites were not run here.
No request to Vapi. What Vapi really does with these settings was **not seen**, only what it documents.

## What was checked

| Question | Result |
|---|---|
| Right fields, right place? | Yes. `pcapEnabled` belongs to `artifactPlan`, `listenEnabled` and `controlEnabled` to `monitorPlan`, both on the assistant sent with the call. All three default to `true` |
| Does ending a call after a spoken opt-out still work? | Yes, by the documentation and the code. Listening and control are separate settings with separate addresses. `endVapiCall` uses only `monitor.controlUrl`, from the event or from the call. The opt-out words come through `serverMessages`, which is unchanged |
| Did anything use the removed code? | No. No import or mention is left outside old reviews. The `ConsentRequiredError` that refuses a call without consent is another one, in `shared/src/errors.ts`, and stays |
| Is a compliance check weaker? | No. `complianceCheck` is unchanged; do-not-call, consent and call hours are not touched |
| Do other settings keep sound? | None found in the documentation read. Recording is off, and video is off by default and only for web calls. We send no `transportConfigurations`, where Twilio's own recording would be switched on. Call logs, transcript and messages stay on, as text |
| Other places that create calls or assistants? | None. `createCall` in `vapiClient.ts` is the only request that does, with no saved assistant and no overrides. `legacy_cli/` has an old client, archived and not part of the services |
| Do the test changes hide something? | No. The compliance file was excluded and never ran; its 9 tests now run and pass, and `@ts-nocheck` is gone. Only tests of removed code were deleted, and the mocks removed from `trialCallCap.test.ts` were for that code |
| Would a test notice the settings being dropped? | Yes. `callClaim.test.ts:383` checks all four in the request, for a trial and a paid customer |
| Tenant isolation, secrets, spend cap, webhook signatures, off-limits files | Not changed |

## Findings

### 1. Low: the reminder to try the fields on a real call is gone
`docs/backlog.md:92`

The old CAL-288 row said "needs one real call to see that Vapi takes the fields". The new row and the Done row don't. The tests replace Vapi, so they can't show it.
*Scenario:* if Vapi refuses a field, every call fails; if it treats `controlEnabled` differently than documented, a call goes on after "stop calling me".
*Fix:* put the sentence back, or add it to the test call in `docs/ops/DEPLOY_PROD.md:228`: the call is accepted, "stop calling me" ends it, and the call at Vapi shows no listening address, recording or packet capture.

### 2. Low, not from this branch: the control address needs no login
`services/calling-service/src/services/vapiClient.ts:277`

Vapi documents `controlAuthenticationEnabled` as off by default, so whoever has a call's control address can control that call while it runs. We don't save or log it, and accept only an address at Vapi.
*Fix:* nothing now. Switching it on means `endVapiCall` must send Vapi's public key; without that, opt-outs would no longer end calls. Do both together or neither.

### 3. Medium, not from this branch: nothing makes the AI say that it is one
`services/calling-service/src/services/vapi.ts:266`

The removed text was also the only one in the services that said "this is an automated assistant calling on behalf of" the customer. It was never spoken, so this branch changes nothing. But the first sentence of a call is "Hi, is this ...?", and neither the speaking rules nor any other code found here adds who is calling or that it is an AI. That depends on each customer's own instructions, and nothing checks them. I found no backlog item for it.
*Scenario:* a customer leaves it out, and people are called by an artificial voice that doesn't say so or name the business. Rules on such calls may require it.
*Fix:* a backlog item, decided before the first call to a customer's lead: ask the lawyer what must be said and when, then have Callora add it to every call.

## Summary for the human

After this change, Vapi is told not to let anyone listen in on a running call and not to capture its network packets, next to the recording that was already off. Ending a call when someone asks not to be called again uses a separate setting, which stays on. The removed files were used by nothing but tests, and the compliance tests, which had never run, now run and pass. Make one test call before calling customers' leads, to see that Vapi accepts the settings and that "stop calling me" still ends the call. Separately, decide with the lawyer what the AI must say about itself at the start of a call: today nothing in Callora makes sure of it.

## After the review (main session)

Not rechecked by the reviewer. 1: the check is part of the test call in `DEPLOY_PROD.md`, and the merge waits for a real call. 2: nothing to do now. 3: filed as CAL-294.
