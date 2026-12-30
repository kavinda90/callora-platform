# CAL-043 security review: what the AI sends to its tools, and the casts on database writes

**Verdict: PASS WITH NOTES.** Answering 200 is right and loses nothing. Two low findings, both small to fix, concern a fact that is lost while the AI is told it was saved, and a cut text that the database refuses.

Branch `cal-043-casts`, commit `7a7c4b1` (PR 221, draft), reviewed 2026-12-30 against `origin/main`.

Run: calling (1,825 pass), notification (2,733), crm (412, 5 skipped), lead (297), root tests (1,846); build of `shared`; type checks of calling, notification, crm and lead. A text cut in the middle of an emoji was written with our Prisma version to a throwaway Postgres of my own, since removed. Vapi's public documentation was read.
Not run: the real-database checks in `tests/integration/`, and any real call. In CI the images and the frontend had passed; the backend, migration and restart jobs were still pending.

## What was checked

| Question | Result |
|---|---|
| Does Vapi send a failed tool request again? | Not by default, says its documentation: only with a `backoffPlan`, and our code sets none. It also says that any status other than 200 is ignored and the AI then hears "no result returned". So the old 500 brought no second try, and the new answer is one the AI can use. |
| A do-not-call request | Not changed. `handleDoNotCall` already caught its own errors and answered 200, and the finished call's result still carries the request (`aiOptOut`). It is better off now: a tool that fails before it in the same request no longer keeps it from running. |
| A call back | A failed save was already caught. If the call can't be looked up, the AI now hears the general message, and the finished call's result still creates the task. |
| A booking that failed halfway | Everything after the booking is saved catches its own errors, so a saved booking is answered as booked. An error before that leaves nothing saved. If the database's own answer to the save is lost, the AI could say it wasn't booked; asking again then finds the booking and says so. |
| Can the message make the AI say something untrue? | Not in the cases above. For `log_fact`, see finding 1. |
| Old assistants | The tools ask for text only, and `escalate_to_human` and `send_followup_email` are still answered. A start time sent as a number is now refused as invalid; the tool never offered that form. |
| Values a tool shouldn't trust | The meeting time must still be a free slot of this customer. The organisation comes from the call, never from the AI. The search accepts only known outcomes. An email address heard on the phone still never replaces one the customer has. |
| What is written | The casts to `Prisma.InputJsonValue` change types only. The spreads (`enrichment`, the import summary, `_next`) copy plain objects and store the same JSON. The guard in `coldSendEvents.ts` still has the id last. |
| `Prisma` from shared | Exported as a type only, so nothing is loaded at run time. |
| `/signals` | Still filtered by the organisation from the login. The list of kinds matches the database's. An unknown kind or a repeated parameter is a 400. |
| Logs | The new line has the tool's name and `describeVendorError()`, without the error's text. |
| Off-limits files, secrets, signature check | Not touched. |

## Findings

### 1. Low: a fact sent as a list is lost, and the AI is told "Got it."

`services/calling-service/src/lib/toolArgs.ts:23`, `services/calling-service/src/services/callTools.ts:616`, `:634` and `:648`

A value that is no text is left out. `log_fact` then goes on with an empty value, saves a note with only the field's name, and answers `ok: true`. Before this change a list of texts was joined with commas and saved.

*Scenario:* the person names two objections and the AI sends them as a list. The note says `[mid-call] objection:` and nothing else, and the AI believes it was recorded. The words are still in the transcript.

The reason for a call back is lost in the same way (`callTools.ts:568`), but there the task itself is still made.

*Fix:* in `toolArgs`, join a list that holds only texts and numbers. In `log_fact`, answer `ok: false` and save nothing when the value is empty.

### 2. Low: a text cut in the middle of an emoji can't be saved

`services/calling-service/src/lib/toolArgs.ts:25`

`slice(0, 1000)` can leave half an emoji at the end. Prisma refuses such a text, in a text column and in a JSON column; I confirmed both. `cutText()` in `services/notification-service/src/lib/mergeTags.ts:44` exists for this reason.

*Scenario:* the AI writes a note of more than 1,000 characters with an emoji exactly at the limit. The booking fails, and the AI says that it couldn't be done. Before this change the note wasn't cut and the booking worked. This is very rare, and the AI is told the truth.

*Fix:* also remove half an emoji after the cut, as `cutText()` does.

## Do the tests prove what they say?

Yes for bookings, wrong types, and one failing tool beside a working one. The two older tests that expected 500 now expect the refusal, and still check that nothing was written or sent, so they aren't weaker. The `log_fact` case checks only that `[object` isn't saved, which is why finding 1 passes. The fake database accepts half an emoji, so no test there can show finding 2.

Not a finding: the import in `services/lead-service/src/routes/internal.ts` has a stray blank line.

## Summary for the human

During a call the AI can ask Callora to do things, such as book a meeting or save a fact. This change makes sure that an oddly written request no longer fails the whole answer, and that the AI is told plainly when something couldn't be done. Do-not-call requests are as safe as before, and slightly safer when the AI asks for several things at once. Two small gaps are left: a fact sent as a list is lost although the AI thinks it was saved, and a very long note that is cut in the middle of an emoji can't be saved. I would fix both in this branch, as they come from it, but neither is dangerous.

## After the review (main session)

- **1:** fixed: a list of texts is joined, and `log_fact` without text saves nothing and says so.
- **2:** fixed: half an emoji at the cut is removed.
- The stray blank line is gone.

Not rechecked by the reviewer.
