# CAL-282 and CAL-122 security review: the AI can hang up; downloads may take 6 minutes

**Verdict: PASS WITH NOTES.** No critical or high finding. Clear up finding 1 before this is used for real calls, and finding 2 before the first call to a customer's lead.

Branch `cal-122-large-downloads`, commit 0fdc604, reviewed 2026-12-29 against `origin/main`.
Checked by reading the code, Vapi's and Caddy's public documentation, Vapi's published API schema and Caddy's source. Run: `callClaim.test.ts` (103 passed) and the opt-out rules on made-up sentences. Not run: the full suites, any request to Vapi with our account, and Caddy itself. No `.env` file was read.

## Findings

**1. Medium (not confirmed): Vapi's schema has no `description` for this tool.** `services/calling-service/src/services/callTools.ts:783`
Vapi's guides show a top-level `description` on an `endCall` tool. Its published API schema (`CreateEndCallToolDTO`, used both for saved tools and for tools inside a call) lists only `type`, `messages` and `rejectionPlan`. One of the two is out of date. The tests use a fake Vapi, so they can't tell.
*If Vapi refuses the field:* every real call gets a 400. No one is dialled and nothing is charged, but `settleReleased` marks each such lead as FAILED, so a campaign would go through its whole list.
*Fix:* confirm with one accepted call before the deploy, or leave `description` out and move its "never use it while they are asking something or have asked you to wait" into `SPEAKING_RULES`, which already says when to hang up.

**2. Medium, legal: the AI now confirms an opt-out that our code may not save.** `services/calling-service/src/services/vapi.ts:251`
The model decides that somebody asked not to be called, confirms it and hangs up. What marks do-not-call is separate: word patterns on the person's words, and on Vapi's summary. Run: "I don't want to hear from you people again" and "Never try this number again" match no pattern in `callOutcome.ts`, nor one in `HARD_STOP_PATTERNS`. Then only the wording of the summary can save them. The gap is older than this branch, but the person now hears a confirmation, and the call ends before they say it again in other words.
*Failure:* the person is told they won't be called, and the lead isn't marked.
*Fix:* give the model a tool of ours that marks this lead do-not-call, to be used before `endCall`, and add the missing phrases. Until then, the rule could leave out the confirmation.

**3. Low: a customer's required notice may be cut short.** `vapi.ts:247`
"One or two short sentences" comes last, after the customer's prompt. Our code adds no legal text of its own, so none of ours is weakened. But a customer may have written a longer notice there (who is calling, that it is an AI, that the call is recorded), and the model may shorten it.
*Fix:* add "Always say in full any notice that the instructions above require."

**4. Low: "Goodbye" isn't always in the call's language.** `callTools.ts:781`
The comment says it is. Vapi uses the language of the transcriber, and `createCall` sets no transcriber, so a prompt in French doesn't change it.
*Fix:* correct the comment. Set the goodbye or the transcriber's language when calls in French are supported.

**5. Low: a promised transfer can now end in a hang-up.** `callTools.ts:564`
`escalate_to_human` answers "Transferring you now", but no call gets a tool that transfers. Before, the person stayed on the line with the AI. Now the model may take the conversation as over and hang up.
*Fix:* until transfers work, let the answer say that somebody will call back, or don't offer the tool.

**6. Low, older: the demo's "Custom Opening Line" does nothing.** `frontend/src/app/(dashboard)/demo/page.tsx:396`
This branch changes its example text, but `routes/demo.ts:186` never uses the field. *Fix:* remove the field or use it.

## Answers

**Is an opt-out lost when the AI hangs up at once?** Not one that our patterns recognise. There are three chances:
1. The final transcript of each turn (`handleTranscriptTurn`): the number is saved first, then the lead, and only then do we ask Vapi to end the call. If the AI has already hung up, that request fails with a warning and nothing is undone.
2. The end-of-call report: `saveFinalOptOut` runs before everything else and reads the whole transcript and the summary, whatever the reason for the end.
3. If the report is lost or saving fails, the call stays open in our database, and the timer reads it from Vapi after 15 minutes. This matters, because Vapi by default sends a report only once.

What isn't recognised is finding 2.

**Result, cost and duration:** unchanged. `assistant-ended-call` is the documented reason and isn't one of the special ones in `readResult`, so the call is COMPLETED, as when the person hangs up. Duration comes from start and end, cost from the report. The outcome is judged from the words, not from the reason.

**A `tool-calls` event for `endCall`:** harmless. The signature is checked first. No case matches, so the answer is 200 with "Unknown tool"; no tool runs and no tool event is stored. Vapi runs this tool itself and doesn't need our answer. Other tools in the same event still run.

**What a customer's prompt can newly do:** make the AI hang up, for example when somebody asks who is calling. It can't reach other data, call others or avoid the checks. An empty prompt is still refused, because that check comes before our rules are added. Newly sent to Vapi are only the rules and the tool: no personal data and no secrets.

**Every path covered:** yes. Campaign, demo and outreach calls all go through `placeCall`, the only caller of `createCall`, and no other service uses Vapi's address. The do-not-call, consent, calling-hours, quota and spend checks are untouched. Sandbox calls dial nobody.

**Caddy:**
- The limit covers the whole site, including the API and `/mmwss`. It counts from the start of the request, so it includes the time to prepare the answer. The export stops itself after 5 minutes, so 6 is enough.
- A slow reader can hold a connection, and the buffers behind it, for 6 minutes instead of 2. Current Caddy 2.11 also ends a response that stalls for a minute, by default. The image is `caddy:2-alpine` without a fixed version, so check at the deploy that the server has a current one.
- I found no live streams or WebSockets in our code that rely on the limit. Reading limits are unchanged, so slow uploads gain nothing.
- The comment is right that one page can't have a longer limit: Caddy's `timeouts` for a path is still capped by the limit for the site.

**The documents:**
- D-033 point 5, CAL-122 and CAL-282 match the code. The limit applies after the next deploy. `Caddyfile` changes only in this timeout, and D-033 records the owner's approval; I can't check the approval itself.
- CAL-283 is right that Vapi records by default and that we never switch it off. "Nobody is told" is true for our code; a customer's own prompt could say it.
- CAL-284: the sums are right (46 seconds for 7.1 cents is about 9 cents a minute), and the prices and call numbers match the plans. I couldn't check the cost of the call itself. The 10 minutes are Vapi's default.
- `docs/plans/CAL-070-gdpr-deletion.md:368` still says 120 seconds.

## Summary for the owner

This can be merged. The AI hanging up doesn't lose results, costs, or requests to stop that our software recognises, and the longer download limit adds little risk. Two things remain. First, Vapi's guides and its technical list disagree about one field we send, so one accepted call must show that calls still go out. Second, the AI now tells people that they won't be called again, while our software recognises only certain wordings. Close that gap before calling a customer's leads.

## After the review (main session)

Not rechecked by the reviewer.

- 1: `description` is gone from the tool; its rules are in `SPEAKING_RULES`. Whether Vapi accepts the call is only certain after a real one.
- 2: the missing English phrases are added and tested, and the AI no longer confirms the request, it only apologises. The do-not-call tool is CAL-285.
- 3, 4: fixed. 5, 6: CAL-286.
- `docs/plans/CAL-070-gdpr-deletion.md` names the new limit.
