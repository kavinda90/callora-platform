# CAL-285 security review: a do-not-call tool for the AI

**Verdict: PASS WITH NOTES.** It can be merged: it only adds a way to be taken off, and weakens none. Settle findings 1 and 2 before the first call to a customer's lead.

Branch `cal-285-do-not-call-tool`, commit 25f2482, reviewed 2026-12-29 against `cal-294-opening-line`.
Run: all calling-service tests (1,742), all pass, and the type check, clean. Everything else below comes from reading the code and Vapi's public API description.
No call was made. Whether the AI uses the tool at the right moment, and what Vapi's report then looks like, was **not seen**.

## What was checked

| Question | Result |
|---|---|
| Can an opt-out be lost? | No path found where the tool was used and nothing is saved, as long as Vapi's result arrives or can be read, and lists the tool |
| No call log yet | The lead is found through the call attempt. If there is no record at all, see 3 |
| Saving fails or takes too long | The finished result shows that the tool was used, and it is saved then. If that fails too, the report gets a 500 and the timer can still read the call |
| Voicemail, demo, customer being deleted | Saved in all three. A voicemail is not put on the retry list, because a marked lead is left out |
| Result read by the timer or the demo page | Same reader (`readResult`) and same save, also for results that are "empty" or "recent" |
| Saved twice | Harmless: the first reason and date stay. Clear spoken words in the finished call still block the number for everyone, also after the tool has marked the lead |
| Did splitting `saveFinalOptOut` change it? | No. "Return if not spoken, or voicemail" became "return if not everywhere", and `everywhere` is spoken and not voicemail. The order of the reasons is the same, and so is everything after it |
| Does it stop later calls? | Yes. The check before every call compares the number with every marked lead of this customer, deleted ones too. That covers other leads, campaigns, outreach calls, follow-ups and demos. Emails are another matter, see 1 |
| Tenant isolation | Kept. The customer comes from the call's own lead or attempt, on a signed event. The AI passes no arguments, so it can't name another lead or number |
| Logs | Error name, code and call id only. The stored tool event has no words and no number |

## Findings

### 1. Medium: outreach emails can go on after the AI's opt-out
`services/calling-service/src/services/callResult.ts:83`

What outreach is told about a call is judged from the words alone; `aiOptOut` isn't used. The tool exists for words our patterns miss, and in that case the result is "OTHER", or even "INTERESTED". Outreach stops a person only for "NOT_INTERESTED", for a booking, or for interest if the sequence is set so.
*Scenario:* someone says in Dutch to be left in peace. The AI uses the tool and no call follows, but the sequence goes on to its next email. Cold email is off today, so this starts to matter when it is switched on. The result of a prompt variant can also be counted as a success.
*Fix:* treat a result with `aiOptOut` as "NOT_INTERESTED". Better, also when the lead is already marked, in case the report doesn't list the tool. Test it with an outreach call.

### 2. Medium: a wrongly used tool can't be undone by the customer
`services/calling-service/src/services/callSignals.ts:230`

I found no code that takes the mark off a lead. The Blacklist page has a remove button for admins, but it doesn't touch this mark, and deleting the lead doesn't help either. This was already so for unclear words; now a model's judgement leads to it as well. The reason saved, `hard_stop:opt_out`, is the same as for words the person said, so afterwards nobody can tell which it was.
*Scenario:* someone says "not now, call me next week", the AI uses the tool, and this customer can never call that number again. That is a safe mistake legally and stays with one customer, but each one loses a prospect. A demo call has the same effect: testing the tool on your own number blocks that number for your organisation.
*Fix:* give the AI's opt-out its own reason, such as `hard_stop:ai_tool`. Then decide whether admins may take it off after hearing from the person, with an entry in the audit log, as D-032 allows for the lists. That is Kavinda's decision, so a backlog item is enough for now.

### 3. Low: a call without any record blocks the number for every customer
`services/calling-service/src/services/callSignals.ts:234`

The tool is described as acting for this customer only. If neither a call log nor an attempt is found, the number goes on the shared list instead. For the finished call that is the older, deliberate choice. During the call it can also happen when matching the call failed for a moment, because a live event carries on after that.
*Scenario:* a short database problem at the wrong moment turns the model's judgement into a block for all customers.
*Fix:* during the call, treat "no record" as not saved, and leave it to the finished result, which already handles it. Otherwise correct the comments and the backlog text.

### 4. Low: some paths have no test
`services/calling-service/src/__tests__/orgClosedWebhook.test.ts:357`

The new tests do prove what they say: marking an open and a closing customer's lead, nothing on the shared list, and saving from the finished call after a failure. The Dutch sentence really isn't recognised by the patterns, so it is the tool that counts. Not tested: a demo call, a call without a log or without any record, a result read by the timer or the demo page, and a voicemail. That a marked lead blocks the same number under another lead is covered by older tests.
*Fix:* add the demo call, the call without a record, and one result read from Vapi instead of reported.

### 5. Low: the safety net rests on a shape we haven't seen
`services/calling-service/src/lib/vapiEvent.ts:56`

Vapi documents messages with a `toolCalls` list, but not what an entry in it looks like. We expect `function.name`, as in its live tool events.
*Scenario:* if the shape differs, an opt-out whose live save failed is lost without an alert, since a failed live save is only a warning in the log.
*Fix:* on the next test call, ask in unusual words not to be called again. Check that the lead is marked, and that the report lists the tool in this shape.

## Summary for the human

The AI can now put someone on the do-not-call list itself, also when they say it in words or a language that our patterns don't know. It stops all later calls from that customer to that number, and if saving fails during the call, it is saved when the call ends. The old protection works as before. Two things are left before calling customers' leads. After such an opt-out, a sequence should stop its emails too, not only its calls. And you should decide whether a customer's admin may undo it when the AI got it wrong, because today nobody can do that in the app. One more test call should show that the AI really uses the tool and how Vapi reports it.

## After the review (main session)

Not rechecked by the reviewer.

- **1:** fixed: when the AI used the tool, outreach is told NOT_INTERESTED and stops.
- **2:** the AI's marks have their own reason, `ai_opt_out`. Whether an admin may undo them is CAL-299, for Kavinda.
- **3:** fixed: during a call without a record nothing is blocked; the finished result decides.
- **4:** tests added for a demo call, a call without a log or any record, and a result read by the timer. The demo page's read and voicemail have no test of their own.
- **5:** a real call's result had the same shape for Vapi's own hang-up tool: `toolCalls[].function.name`. Not seen yet for this tool.
