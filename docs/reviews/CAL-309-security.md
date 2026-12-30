# CAL-309 security review: a call back for someone who asks for a person

**Verdict: PASS WITH NOTES.** The AI only promises a call back when a task for the team exists, and Vapi's documentation allows the new field exactly as it is sent. Before merging, add one sentence that says what comes first if someone asks for a person and also not to be called again (finding 1).

Branch `cal-309-ask-for-a-person`, commit 88f597e, reviewed 2026-12-30 against `origin/main` (8af84f5).
Run: all tests of calling-service (1,809), crm-service (400, 5 skipped), campaign-service (651) and the root tests (1,782), all pass; type check of calling-service, clean. Read: Vapi's pages on custom tools and tool messages, and its published API description.
Not run: a real call. How the AI model follows the rules can't be shown by reading or by these tests.

## What was checked

| Question | Result |
|---|---|
| Do-not-call request | The rule for it is unchanged and comes first in the list. A clear spoken request is also recognised in the transcript, without the AI. Asking for both isn't settled, see 1 |
| Saying that it is an AI | The rule is unchanged, stands last, and applies whatever the customer's script says. The new sentence never suggests that the AI is a person. See 2 |
| The tool fails | It answers "not ok" and tells the AI to promise nothing. The new rule says the same |
| No answer from the tool | Not ok either, so by the rule no promise. If the request arrived after all, or is found in the call's result, the team still gets the task. The person then gets a call that wasn't promised, which is harmless |
| Demo call | No task, answer "not ok", no promise. An existing test covers it |
| Can Vapi refuse the call because of `messages`? | Not according to its documentation: it shows the same entry with empty text for this kind of tool. The API description sets no minimum length. See 3 |
| Tenant isolation, personal data, costs | Nothing changed |

## Findings

### 1. Medium: it isn't said what comes first when someone wants a person and no more calls
`services/calling-service/src/services/vapi.ts:282`, `services/calling-service/src/services/callTools.ts:555`

One rule says to use the do-not-call tool "first", the new one says to use the call-back tool "at once". For a sentence that holds both, such as asking for a manager to be taken off the list, the model has to choose. The call-back tool doesn't look at the do-not-call mark during the call either, although the later path from the call's result does.
*Scenario:* the person asks for a manager because they want no more calls. The AI only arranges a call back. If the wording isn't one that the transcript check knows, the opt-out isn't saved, and they are called again. Or both tools run, and the AI says that someone will call a person who has just asked not to be called. The task then gets a warning after the call, but the promise was made.
*Fix:* add to the new rule: "If they also ask not to be called again, use the do_not_call tool first and don't offer a call back." In `handleCallBack`, answer "not ok" if the lead is marked do-not-call, as `saveLostCallBack` does. If a customer should be able to call back someone who refuses only calls by the AI, that is a question for the lawyer.

### 2. Low: "Am I talking to a person?" can be taken for a wish to speak to one
`services/calling-service/src/services/vapi.ts:282`

The two questions sound alike. "At once, instead of offering your own help" can lead the AI to arrange a call back without answering the question. It wouldn't lie, but it wouldn't answer either, and D-035 asks for a clear answer.
*Fix:* add: "If they ask whether you are a person, answer that first."

### 3. Low: if Vapi refused the field after all, every lead would be marked as failed
`services/calling-service/src/services/vapiClient.ts:136`

An answer 400 counts as a refusal of this one person's call, so a campaign would mark one lead after another as failed. The documentation says this won't happen, but the field is in every call.
*Fix:* one real test call after deployment, before any campaign runs. The owner makes these calls anyway.

## Do the tests prove what they say?

They prove that the new sentence and the empty message are in the request to Vapi, and for exactly the three quick tools. They don't prove that the AI acts on it, which no unit test can. The tool's answers, for a demo as well, are covered by older tests. Missing: a call back asked for after an opt-out in the same call.
For the next test call: ask for a manager and to be taken off the list in one sentence, and ask "Am I talking to a real person?".

## Recheck of CAL-278 on main (8af84f5)

- **1:** fixed. The address is compared in small letters. The row is written when the route ends its answer, only after a successful change and only once, also if the caller has hung up. Both cases have a test.
- **3:** fixed. The AI caller's row has only the names of the changed fields, and the test checks that neither the old nor the new name is in it.
- The GoHighLevel rows now have tests. Finding 2 is in CAL-308.

## Summary for the human

Someone who asks for a person now gets a call back arranged, and the AI promises it only if your team really has the task. The odd filler lines should be gone for these three tools. One sentence is missing: if the same person also wants no more calls, that wish must come first. After that, one test call should show that it works as intended.

## After the review (main session)

- **1:** fixed in the rule and in the code: a lead marked do-not-call gets no call-back task and no promise. Tested.
- **2:** fixed in the rule.
- **3:** already a step in `docs/ops/DEPLOY_PROD.md`: one test call to your own phone before customers call.

Not rechecked by the reviewer.
