# CAL-286 security review: a call back instead of a transfer, and a required script

**Verdict: PASS WITH NOTES.** It can be merged. Settle finding 1 before the first call to a customer's lead, and finding 2 before CAL-299 is built.

Branch `cal-286-call-back` (CAL-286, CAL-297, CAL-295), commit 7229c01, reviewed 2026-12-30 against `cal-285-do-not-call-tool`. The fixes after the CAL-285 review (cf9b7e0) are at the end.
Run: all tests of calling-service (1,753), campaign-service (610) and auth-service (320) and the root tests (1,782), all pass, and the type checks of the three services, clean.
Not run: the integration checks, which need a database, and the frontend's type check, because its packages aren't installed in this copy. No call was made. What the AI really says is **not seen**.
D-036 itself was not reviewed.

## What was checked

| Question | Result |
|---|---|
| Whose task is it? | The customer and the lead come from the call's own record, on a signed event. The AI gives only a reason. The lead's contact is linked only if it belongs to the same customer |
| Asked twice | One open task per lead. For requests at the same moment, see 3 |
| Closed organisation, demo call | No task, and the AI is told not to promise anything |
| Saving fails | No promise |
| Can the contact number change our rules? | Not by its place: it is one line of at most 100 characters, template signs are broken up, and our rules come after it. Only admins can set it |
| Still a transfer or a default script anywhere? | Not on the website or in the app. One public docs page still lists the old tool, see 5 |
| Other ways to save a script | `PATCH /api/settings` still accepts an empty or unfinished script, and sign-up doesn't look for the brackets. An empty one is harmless: the call is refused before anything is charged. For an unfinished one, see 4 |
| A customer without a script | Campaign, follow-ups, outreach and the demo page each say what is missing and where to fill it in. Settings can't be saved without a script, with a clear message |
| Do-not-call, consent, call hours, spend cap, signatures, secrets, off-limits files | Not changed |

## Findings

### 1. Medium: the promised call back depends on someone finding the task
`services/calling-service/src/services/callTools.ts:542`, `frontend/src/app/(dashboard)/tasks/page.tsx:99`

The task belongs to nobody, nobody is told about it, and the Tasks page shows neither a phone number nor a link to the lead. The page would show a link to a contact, but the list from the server doesn't include one.
*Scenario:* the AI says that someone will call back. The team never opens Tasks, or sees "Call back: Biz" without knowing which number to call. With the transfer gone, this is the only way to reach a person.
*Fix:* put the lead's number in the task or link to the lead, and email the admins as for a qualified lead. The email is a new one, so Kavinda decides on it.

### 2. Medium, for CAL-299: the reason alone doesn't show that only the AI made the mark
`services/calling-service/src/services/callSignals.ts:235`

If the AI's tool marks the lead first, the finished call doesn't change the reason, also when it finds the person's own words. The reason stays `hard_stop:ai_opt_out`. Clear words still block the number on the shared list. Words that are only probably an opt-out leave no other trace.
*Scenario:* someone asks to be left alone in words that count only at the end of the call. An undo button that trusts the reason offers this lead as the AI's mistake, against D-036. Nothing is wrong today, because nothing can undo a mark yet.
*Fix:* let the finished call replace `ai_opt_out` when the person's words or the summary give a reason, and test it. The undo should also check the shared list and the words of the call.

### 3. Low: a second request can be lost or doubled
`services/calling-service/src/services/callTools.ts:540`

The check and the saving are two steps, so two requests at the same moment can make two tasks. And while a task is open, a later request adds nothing to it.
*Scenario:* someone asks for a price on Monday and on Thursday says "call me after 3 pm". The AI promises it, but the task still has only Monday's text.
*Fix:* add the new reason to the open task. Two tasks at worst are harmless.

### 4. Low: an unfinished script can still be read out
`services/campaign-service/src/routes/settings.ts:53`

Only the settings form's route refuses the example's two brackets, and only in exactly that wording. Through `PATCH /api/settings`, sign-up, a prompt variant or an outreach step they are saved, and the call is made.
*Scenario:* a customer copies the example into a prompt variant, and the AI says "our company offers what you offer". Embarrassing, not dangerous: our rules still apply.
*Fix:* make the same check once before dialling, next to the one for an empty script, with the same pause.

### 5. Low: leftovers
- `docs/public/calling/overview.mdx:20` still lists "escalate" as a tool, and doesn't mention the call back or `do_not_call`.
- The messages say "your AI caller's instructions", but the field in Settings is now called "Script". Use one word.
- Saved transfer numbers can be phone numbers of team members. They stay stored and are in the export, but no page shows or deletes them any more, and the page about removing a member no longer mentions them. Nothing uses them. Delete them, or note it in CAL-300.

### 6. Low: gaps in the tests
`services/calling-service/src/__tests__/orgClosedWebhook.test.ts:358`

The tests prove one task for a repeated request, no promise when saving fails, no task for a closing customer, and the refused scripts. Not tested for the new tool: a demo call, a contact that belongs to another customer, and a contact number with template signs or line breaks. I read all three, and they are right.
*Fix:* one test each. The one about the other customer's contact matters most.

## The fixes after the CAL-285 review

| Finding there | Result |
|---|---|
| 1, outreach goes on | Fixed when the result lists the tool, tested for the report and the timer. A lead already marked, but without the tool in the result, isn't covered, so the check on a test call is still needed |
| 2, no undo | The AI's mark has its own reason, and the undo is approved as CAL-299. See finding 2 above |
| 3, no record blocks everyone | Fixed during the call: nothing is saved then, and the finished result decides. Tested |
| 4, tests | Added for a demo call, a call without a log or record, and a result read by the timer |
| 5, unseen shape of Vapi's result | Open until the test call |

## Summary for the human

The AI no longer announces a transfer that never happens. It promises a call back only when your customer's team has a task for it, and that task can't end up with another customer. A script is now required, and customers without one are told so everywhere. The weak point is what happens after the promise: nobody gets a message about the task, and it doesn't show which number to call. Fix that before calling customers' leads, or people will wait for a call that doesn't come. When you build the undo for the AI's do-not-call marks, don't rely on the saved reason alone. On the next test call, ask for a person and check the task, then ask in unusual words not to be called again.

## After the review (main session)

Not rechecked by the reviewer.

- **1:** the task has the phone number now. An email to the admins is CAL-301, for Kavinda.
- **2:** noted in CAL-299.
- **3:** a later request is added to the open task. Two at the same moment can still make two tasks.
- **4:** fixed where the call is made: with the example's brackets in the script nobody is called, wherever the script was saved.
- **5:** the texts and the public page are corrected. Saved transfer numbers are left to CAL-300.
- **6:** tests added for a demo call and another customer's contact.
