# CAL-299 security review: undoing the AI's do-not-call marks

**Verdict: FAIL.** Only finding 1 blocks, and the fix is small: the page can hide the very words that decide whether the person asked not to be called. The rest of the design is careful.

Branch `cal-299-undo-ai-marks`, commit d10b241, reviewed 2026-12-30 against `origin/main` (507dff0).
Run: all calling-service tests (1,771), all pass, and the type check, clean. I also ran the check of a person's words on 15 short conversations.
Not run: the integration check, which needs a database, and the frontend. No call was made.
D-036 itself was not reviewed.

## What was checked

| Question | Result |
|---|---|
| Can an undo remove a mark that follows the person's own words? | Not for words our patterns know, in English, French or Spanish, clear or unclear, in any of the lead's calls. Yes for a short answer to the AI's question and for words the patterns miss, see 1. For a small race, see 3 |
| Voicemail, no words, call not over | A mark without words or with an open call stays. A voicemail greeting counts as words, which is harmless |
| Several leads with one number | Each mark is separate, and one that is left still blocks the number. The page then says "can be called again" too early |
| Does a later result mark the lead again? | Yes. The undo doesn't stop a report that arrives afterwards from setting a mark, which is the safe side |
| Does anything contact the person by itself? | Not through this lead: it becomes "called", without a date, and its outreach stays stopped. Other planned calls can, see 4 |
| Tenant isolation | Kept. The customer comes from the verified login, in the list and in the undo itself. Calls are read only for leads of that customer |
| Roles and blocked customers | Only an admin can undo. Members and viewers see the list. Blocked customers and those being deleted get 402, and an operator's login doesn't work here |
| What the list reveals | The customer's own leads and their words. "On the do-not-call list for all of Callora" tells that the number is on the shared list, not why or through whom |
| Audit log | Action, who, and the lead's id. No name, number or words. It is in the same transaction as the undo |

## Findings

### 1. High, blocks: the page can hide the words that matter
`services/calling-service/src/services/aiOptOuts.ts:64` and `:77`

For words our patterns don't know, the admin's eye is the only protection left. The page shows only the person's own lines of the newest call, and of those only the **first** 2,000 characters.
- **Answers lose their question.** I ran these: "AI: Should I take you off our list? / User: Yes, please." and "AI: You don't want to be called again? / User: That's right." Neither counts as a request to stop. The admin sees only "Yes, please." and can undo it.
- **The end is cut off.** People ask not to be called at the end of a call. In a long one, those words are not shown, and nothing says that text is missing.

*Scenario:* someone agrees to be taken off the list, the admin sees a friendly "Yes, please", presses Undo, and the person is called again after a clear request. That goes against D-036 and can be illegal.
*Fix:* show the conversation with both sides, and its end if it has to be shortened, with a note that it was. Test both.

### 2. Medium: the call's summary isn't used or shown
`services/calling-service/src/services/aiOptOuts.ts:65`

If only the summary says that someone asked not to be called, the mark is one that nobody can undo. If the AI's tool was used as well, there is more evidence, but the mark can be undone and the page doesn't mention the summary.
*Scenario:* the words are in a language that neither our patterns nor the admin knows. The summary says plainly "asked not to be called again", and the admin never sees it.
*Fix:* show the summary next to the conversation. Keeping the mark because of it alone would make most undos impossible, so showing it is enough.

### 3. Low: a fuller report in the same moment
`services/calling-service/src/services/aiOptOuts.ts:91`

The words are judged first, and the mark is taken off after that. A report that arrives in between finds the lead still marked, so it changes nothing, and saves its fuller words afterwards. If those are an unclear request, the undo goes through. Clear words are safe, because they go on the shared list. This takes a report within moments of the undo, for a call that was already read by the timer or the demo page.
Related: if the marking call has no call log yet, the page judges and shows an older call instead.
*Fix:* allow the undo only some time after the mark, for example an hour. By then the call and its report are normally in. That covers both.

### 4. Low: other plans for the number start again
`services/calling-service/src/services/aiOptOuts.ts:85`

"Nothing calls the person by itself afterwards" holds for this lead only. The mark blocked the number everywhere for this customer. The same number as another lead in a running campaign, or in another outreach sequence with a call step still to come, is dialled when its turn comes.
*Fix:* say so in the confirmation and correct the comment. Nobody expects "Undo" to start a call the same day.

### 5. Low: the list is limited to 100, and marks that stay never leave it
`services/calling-service/src/services/aiOptOuts.ts:41`

A customer with more than 100 marks doesn't see the older ones, and nothing says so. Every visit to the page also reads all calls of those leads, with their whole transcripts. That is bounded by the 100 leads and few calls each, so it is fine for now.
*Fix:* say when there are more, and add pages when a customer gets there.

### 6. Low: erased words count as words
`services/calling-service/src/services/aiOptOuts.ts:64`

For a customer marked for deletion, a transcript is replaced by "[REDACTED]". If that deletion is called off, the page shows "[REDACTED]" as what the person said, and the mark can be undone.
*Fix:* treat it as "no words".

## Do the tests prove what they say?

Mostly. They show that a mark stays after clear, unclear, French and earlier requests, without words, during a call, and with the number on the shared list. They also show that nothing is written then, that a new mark wins, and that other roles and customers are refused. Three gaps:
- The sentence in the successful undo, "Laat me met rust", is Dutch for "leave me alone". The test proves that a real request can be undone. Use a misunderstanding, such as "Not now, call me next week", and keep the Dutch one as a named, accepted limit.
- Nothing tests an answer to the AI's question or a long call (1), or two leads with one number.
- No test shows that the undo is taken back when the audit row can't be saved. The test database has a way to make a write fail.

## For the lawyer

An admin may take off a mark after reading what was said. Is their judgement enough, also in a language they don't speak, and what should be kept as proof? Today that is who did it, when, and for which lead.

## Summary for the human

An admin can undo the AI's mark, and Callora refuses when it recognises the person's own request, has no words, or finds the number on the shared list. No other customer's data can be reached. But the page leaves out what the AI asked and cuts off the end of long calls, so a clear "yes, take me off" can look like a harmless "yes, please". Show the conversation with both sides and its end, and the summary, and this can be merged.

## After the review (main session)

- **1:** fixed: the page shows both sides of the conversation, and its end, with a note, if it is longer than 8,000 characters.
- **2:** fixed: the summary is shown.
- **3:** fixed: an undo is possible an hour after the mark.
- **4:** fixed: the confirmation says so.
- **5:** the page says when there are more than 100.
- **6:** fixed: erased words count as no words.
- **Tests:** a misunderstanding is what is undone; the Dutch request is a named limit; tests added for the points above.

## Recheck

**Verdict: PASS WITH NOTES.** Nothing blocks the merge any more. The verdict at the top was for d10b241.

Commit 9a0f18e, rechecked 2026-12-30.
Run: all calling-service tests (1,778), all pass, and the type check, clean.
Not run by me: the isolation check on a real database and the frontend's type check. That both pass is the main session's report.

| Finding | Result |
|---|---|
| 1 | Fixed. Both sides of the conversation are shown, and its end if it is longer than 8,000 characters, with a note. The admin is told to read it to the end. Tested with the question and its answer, in a long conversation |
| 2 | Fixed. The summary is shown above the conversation |
| 3 | Fixed for the race: for an hour after the mark the server refuses the undo, and it still does while a call is open. If the marking call never got a call log, an older call is still judged. That is very rare |
| 4 | Fixed. The confirmation and the comment say it |
| 5 | Settled for now. The page says when only the newest 100 are shown. Older ones can't be reached until pages are added |
| 6 | Fixed and tested |
| Tests | Fixed. They now undo a misunderstanding, name the Dutch request as a limit, and show that a failed audit row leaves the mark in place |

### What stays, by design

A request that our patterns don't know, in another language or as an answer to the AI's question, can still be undone by an admin. They now see everything they need to judge it. That is what D-036 decided, and the question for the lawyer stands.

### Notes

**1. Low: an internal tag can appear as the summary.** `services/calling-service/src/services/aiOptOuts.ts:92`
For an outreach call, the summary field first holds our tag with the recipient's id and the start of the prompt. If the result brings no summary, the page shows that text. It is the customer's own data, but confusing.
*Fix:* leave out a summary that starts with `__outreach_recipient__:`.

**2. Low: "can be called again" isn't always true.** `frontend/src/components/ai-opt-outs.tsx:21`
If another lead with the same number is still marked, the number stays blocked. This errs on the safe side.
*Fix:* say "The mark is removed" instead.

### Summary for the human

The admin now sees the whole end of the conversation, with the AI's questions and the summary, before undoing a mark, and has to wait an hour until the call is fully saved. Callora still refuses on its own when it recognises the person's request. This can be merged. What remains is the judgement of your customers' admins, which you accepted in D-036 and the lawyer should confirm.

## After the recheck (main session)

Both new notes are fixed: our outreach tag isn't shown as a summary, and the page says "The mark is removed".
