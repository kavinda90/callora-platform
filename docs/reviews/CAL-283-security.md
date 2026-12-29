# CAL-283 security review: no recordings, and a maximum call length

**Verdict: PASS WITH NOTES.** It can be merged. Findings 1 and 2 should be done before the first call to a customer's lead.

Branch `cal-283-no-recording`, commit 2482ab9, reviewed 2026-12-29 against `origin/main` (generated Prisma files left out).
Read: Vapi's public documentation, its API schema (`https://api.vapi.ai/api-json`) and its pricing page, all on that day.
Run: `callClaim.test.ts` and `trialCallCap.test.ts`, 110 tests, all pass. The full suites and the type check were run by the author, not here.
No call, no request to a vendor account and no `.env` file. So what Vapi really stores was **not seen**, only what it documents.

## What was checked

| Question | Result |
|---|---|
| Right field, right place? | Yes. `recordingEnabled` belongs to `ArtifactPlan`, and `artifactPlan` to the assistant sent with the call. The default is `true`. The older field directly on the assistant is deprecated |
| Mono and stereo audio | Off. The schema names both URLs under this one setting |
| Video | Off by default, and only for web calls. We make none |
| Recording at Twilio | Off by default (`transportConfigurations.record`), and separate from this setting. We never send it |
| Packet capture | On by default, but documented only for numbers of the provider `vapi` or `byo-phone-number`. Ours are imported as `twilio` (finding 4) |
| Call logs | Stay on. Described as debugging output, with no mention of audio |
| Does our code use a recording? | No. Nothing reads a recording URL |
| Transcript, summary, end-of-call report, spoken opt-out | Not affected, according to the documentation: the transcript has its own setting, on by default, and live transcripts come through `serverMessages`, which is unchanged |
| Does every call go through this? | Yes. Campaign, outreach and demo calls all use `placeCall`, then `callRequest`, then the only `createCall`. Nothing else asks Vapi for a call. Sandbox calls never reach Vapi |
| Can a setting at Vapi override it? | No saved assistant is used, so no assistant setting in the dashboard applies |
| Maximum length | Valid (Vapi allows 10 to 43,200 seconds). Trial 120, every other status 300. The type now requires it |
| Result of a call cut off at the limit | `exceeded-max-duration` becomes `COMPLETED`, with transcript, length and cost. It is qualified like any other call and not retried as unanswered. An opt-out said before the cut is still looked for in the final report |
| Would the tests notice the setting being dropped? | Yes. `callClaim.test.ts` checks the request sent to Vapi for a trial and a paid customer, both fields. No test covers `exceeded-max-duration` (finding 6) |
| Tenant isolation, secrets, do-not-call, consent, call hours, spend cap, webhooks | Not changed. No off-limits file is touched |

**What Vapi still keeps:** the transcript and messages, a summary, the call logs, our instructions to the AI, the person's number and the business name, and times and cost.
Its pricing page gives 14, 30 or 180 days of "raw data retention", depending on the plan. Recordings of calls made before this change are not removed by it.

## Findings

### 1. Medium: the privacy policy says that we get recordings
`frontend/src/app/privacy/page.tsx:82`

"Vapi returns call recordings and transcripts to Callora." Callora never kept recordings, and now none are made. The page is public and is a legal text.
*Fix:* "Vapi returns transcripts and summaries of the calls to Callora and keeps a copy for a limited time." CAL-263 covers this page; this sentence can go first.

### 2. Medium: at the limit the call is cut without a word
`services/calling-service/src/services/vapi.ts:246`, `services/calling-service/src/services/vapi.ts:249`

Vapi documents the maximum as "a hard cutoff that ends the call immediately". The limit is now half as long, so more people will meet it, and the speaking rules don't mention a limit.
*Scenario:* someone is agreeing on a time, or is about to ask not to be called again, and the line goes dead. The booking is lost, or the request is never said and so never saved.
*Fix:* let the AI wrap up before the limit, for example at 4:15 of 5:00 and 1:30 of 2:00. Vapi documents a `call.timeElapsed` hook for this, but its published schema doesn't list that hook for an assistant. Try it on the test call first: a refused field would stop every call.

### 3. Low: other texts that are no longer true
- `docs/overview/About_EzLeadsAI.md:70`: "Each call is recorded". The repository is public.
- `frontend/src/app/(dashboard)/settings/data/data-page-client.tsx:58` and `:145`: they name recordings at the calling provider. That holds only for older calls, and the transcripts kept there are not named. Better: "Transcripts and call details held by our calling provider".
- `services/calling-service/src/compliance/consent.ts:7`: "This call may be recorded for quality and training". Only tests use this function, so nobody hears it. Remove the sentence before anyone connects it.
- `services/calling-service/src/compliance/retention.ts`: periods for recordings that don't exist, also used only by tests.
- `services/calling-service/src/services/callClaim.ts:266`: the comment says that a call ends after 600 seconds. The 15 minutes there are still long enough.

### 4. Low: packet capture is left at its default
`services/calling-service/src/services/vapiClient.ts:274`

It doesn't apply to today's Twilio numbers. With a number from Vapi or our own phone line it would start by itself, and the documentation doesn't say whether it holds audio.
*Fix:* `artifactPlan: { recordingEnabled: false, pcapEnabled: false }`, and the same in the test.

### 5. Low, not from this branch: live listening stays possible
`services/calling-service/src/services/vapiClient.ts:269`

Vapi creates an address for listening to each running call, by default without a login. We don't use, save or log it.
*Fix:* `monitorPlan: { listenEnabled: false }`. Leave `controlEnabled` on: ending a call after an opt-out needs it.

### 6. Low: no test for a call that reaches the limit
`services/calling-service/src/lib/vapiEvent.ts:61`

The right result comes from the default case. A later change to that list could count these calls as unanswered, and the person would be called again.
*Fix:* add `exceeded-max-duration` to the table in `services/calling-service/src/__tests__/lostResult.test.ts:402`, expecting `COMPLETED`.

## To check on the approved test call

1. The call at Vapi has a transcript and no recording address, neither mono nor stereo.
2. It has a summary. Vapi's schema says one is made by default; its page about the end-of-call report says only if configured. We configure none, and part of the opt-out detection uses it (CAL-285).
3. Recordings of earlier calls: delete them at Vapi, or let them expire.

## Summary for the human

The change does what you decided: by Vapi's documentation, no audio of any call is kept any more, and a paid call ends after 5 minutes. All calls go through this one place, nothing in Callora needs the audio, and transcripts and opt-outs work as before.
Vapi still keeps the written transcript for a limited time, so the question to the lawyer about telling people remains open. Before calling customers' leads, correct the sentence in the privacy policy and let the AI say goodbye before the limit, because now the line simply goes dead.
The test call should confirm that no recording is there.

## After the review (main session)

Not rechecked by the reviewer.

- 1: the privacy page changes with CAL-263, once the lawyer has agreed to the new text (D-030). In CAL-288.
- 2: the AI is told to keep the call under four minutes, or one and a half during a trial. The hook isn't used, because Vapi's schema doesn't list it.
- 3: texts and comment corrected; the two unused files are in CAL-288. 4, 5: CAL-288. 6: test added.
