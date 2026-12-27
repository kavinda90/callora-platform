# CAL-181 security review: an opt-out in a reply is never lost

Branch `cal-181-reply-optouts`, commit 92d9353 against `origin/cal-206-unsubscribe-limit`. Reviewer: security-reviewer, 2026-12-26.
No separate plan: the backlog rows CAL-181 and CAL-040 and the notes on CAL-031 and CAL-051 describe it.

**Verdict:** FAIL (block) until findings 1 and 2 are fixed: in both, an opt-out is still lost. Both fixes are small and were tried.
Finding 3 is best done in the same change. The rest can follow.

*Run* means I ran the real functions or the real worker with the test suite's fake database and a fake Gemini. *Read* means by reading only.
Known and accepted: Resend's event holds no text until CAL-031, so today only the subject can hold an opt-out.

## Before merging

### 1. Medium: an opt-out written next to our subject is lost
`services/notification-service/src/lib/optOut.ts:206`. If the subject still contains ours, all of it is ignored, also the words the
sender added. *Run:* "Unsubscribe Re: (our subject)", "STOP - Re: (our subject)" and "Re: (our subject) - please remove me from your list" are
read as empty; the worker blocks nobody and marks the reply as handled. Today the subject is the only place that counts, and our error page now
asks people to change it, so adding a word is a likely way to do so. A very short subject of ours also hides one by accident: after a subject "s",
"Unsubscribe" is ignored.

*Fix:* cut our subject out, only where it stands as whole words, and judge what is left before and after it (each on its own line, without
"Re:" and separators). *Run:* a version of this finds all of the above, still ignores our own words, gives the right answer for the branch's
own cases, and takes about 0.1 s for subjects of over 2 million characters.

### 2. Medium: after a failed write, Gemini is asked again and may answer differently
`services/notification-service/src/workers/coldReplyWorker.ts:126`. The first answer isn't kept. *Run:* Gemini says "unsubscribe", saving the block
fails, and on the next try Gemini answers "other" (the same happens if it is refused or away and the words aren't on our lists): no block, and the
reply is marked as handled. Each try also pays for Gemini again, now up to 10 times instead of 3. It matters once replies have text (CAL-031).

*Fix:* save `classification`, `summary` and `classifiedAt` right after `classifyReply`, and use them when `classifiedAt` is set. *Run:* the opt-out
is then saved on the second try, and the branch's own worker tests pass. Fix finding 6 with it, or a summary that can't be saved
would stand before the opt-out.

## Soon

### 3. Medium: common French requests are missed, and some harmless sentences block
`services/notification-service/src/lib/optOut.ts:126-147`. Without a text no Gemini helps, so the words decide alone. *Run:*

- **Missed by both lists:** "Arrêtez vos envois", "Veuillez m'enlever de votre liste", "Je veux être retiré de votre liste", "Ôtez-moi de votre liste",
  "Je ne veux plus de vos courriels", "N'envoyez plus rien", "Ne pas me contacter", "Veuillez ne plus communiquer avec moi", "Cessez toute
  communication", "Stop svp", "Stop merci".
- **A slip:** the last loose pattern (`:146`) needs two spaces before "de votre liste", so "retiré de votre liste" never matches.
- **Wrongly a clear request, which Gemini can't correct:** "Envoyez-moi plus de courriels svp" (asks for more), "Personne ne me contacte jamais",
  "Je n'ai pas de courriel, merci d'appeler", "Comment arrêter les emails indésirables avec votre outil?".

*Fix:* add `m'` with "enlever/ôter", "envois", "communiquer avec", "ne pas me", and `svp|stp|merci` after "stop"; make the text before the list
optional in `:146`; move "plus/pas de courriels svp", "ne me contacte jamais" (not the `-ez` form) and "arrêter les emails" to the loose list.
A missed request is worse than a wrong block.

### 4. Medium, before CAL-031: replies per person have no limit any more
`services/notification-service/src/routes/coldEmailInbound.ts:195-243`, `workers/coldReplyWorker.ts:126,139,158`. Until now the first reply closed the
door when the sequence stops on reply. Now every later reply is stored and read. Whoever holds a reply address can therefore:

- cause a Gemini request with every reply that has a text (*run:* 50 late replies, 50 requests), paid from the customer's budget. Today that is 0,
  because there is no text;
- have one more address blocked per reply, as the sender's address isn't proven. That also stops that person's outreach, calls included. It stays
  within the one organisation (*run*), and the customer can remove a block, but not restart the outreach. This works today.

*Fix:* count the person's replies of the last 24 hours (the index exists). Above a small number, decide by words only and block only the address we wrote
to. That one must always be blocked.

## Later

### 5. Low: a task and a deal can be made more than once (older, now likelier)
`services/notification-service/src/workers/coldReplyWorker.ts:199-248`. *Run:* if marking the reply as handled fails three times, there are 4 tasks and
4 deals; with 10 tries up to 10 of each. After a failed first delivery `late` is unknown, and a late reply gets a task and a deal too (`:184`, the tests
expect it). *Fix:* create the task and the deal and mark the reply as handled in one transaction.

### 6. Low: characters the database refuses
*Read.* `services/notification-service/src/lib/coldEmailAi.ts:133,171` cuts the summary in the middle of an emoji, which Postgres refuses according to the
note at `:85`. The opt-out is saved first, but the job then fails 10 times and the reply is never marked as handled. A null character in the subject or
text makes `routes/coldEmailInbound.ts:216` fail on every delivery, so that reply is lost. *Fix:* cut by character, as `:86` does, and
remove null characters before storing.

### 7. Low: out-of-office can undo a stop on click
`services/notification-service/src/workers/coldReplyWorker.ts:172-183`. `late === false` doesn't mean that this reply paused the person. *Run:* the sequence
doesn't stop on reply but on click; the person replies, clicks, and the reply is then read as out-of-office: their emails start again. With both
switches on, a click between the reply and its reading does the same (*read*). *Fix:* put "paused by this reply" (`seq.stopOnReply && !late`)
in the job and use it here, and don't resume if the sequence stops on click and one of the person's emails has a `clickedAt`.

### 8. Low: Gemini doesn't see the subject
`services/notification-service/src/lib/coldEmailAi.ts:148`. *Run:* subject "Opt out" with the text "Sent from my phone": Gemini judges only the text, and
the loose words in the subject are dropped. No effect until CAL-031. *Fix:* put the sender's own subject in the prompt.

### 9. Low: after the last try nobody looks again
`services/notification-service/src/lib/queue.ts:94-97`. *Read:* the 10 tries take 4 hours and 15 minutes. After that, or if Redis loses the job, the reply
stays unhandled; the error count is the only sign. *Fix:* a daily job that queues unhandled replies older than 5 hours again, under a new job id.

## Checked, no finding

- **Late replies and idempotency.** *Run:* late replies are stored and read, without a change of status or count. *Read:* a second delivery finds the stored reply,
  and the job id keeps it to one job. When `late` is unknown, nothing starts again. Two events for one email remain CAL-041.
- **Order of writes.** *Run:* a failure at each step of an opt-out runs again and counts once; a complaint is never weakened.
- **Early returns.** *Read:* a closed organisation is never opened again and sends nothing, and nothing in the services deletes single recipients.
- **Starting again.** *Read:* held, finished and unsubscribed people stay so, and a step that may have gone out isn't sent twice. Two replies at the same moment
  can at worst leave someone stopped, except for a real answer stored in the milliseconds between the check and the resume (`:174-179`).
- **Tenant isolation.** *Run and read:* the organisation comes from our own send behind a verified token; blocks and stops stay within it.
- **English patterns.** *Run:* the accent stripping changes no English answer in the branch's test texts. Only a sentence that begins with "Si" is now a
  condition; it still counts as a loose request.
- **Time.** *Run:* 50,000 characters of 60 repeated pieces, each with 20 beginnings and ends: at most 36 ms for both lists. Subjects of several million
  characters: under 0.5 s; the route takes 5 MB at most.
- **Costs.** *Read:* `reserveGemini` still comes before each request and the tokens are recorded after it; no text means no request.
- **Logs.** *Read:* only ids, reasons and the safe form of errors; no address, subject or text.

Off-limits files: none changed. No secrets, migrations or new dependencies. *Run:* all 2,166 tests of notification-service pass, and it typechecks.

## Summary

The change closes the big gaps: late replies are read, the address we wrote to is blocked, all outreach stops, and a failed write is tried again for hours.
Two ways to lose an opt-out remain. If someone adds "unsubscribe" to our subject instead of replacing it, nothing happens, and that is the main way
that works today. And if a write fails, the second reading may decide differently from the first. Both are small to fix; after that and a short check it
can be merged. The French list should grow in the same change, and the limit per person must be there before replies arrive with their text.

## After the review (main session)
- **1 fixed.** Our subject is cut out where it stands as whole words; what is before and after it is judged on lines of its own.
- **2 fixed.** The answer is saved before anything is done with it, and a second try uses it.
- **3 fixed.** The missing French forms are in; the ambiguous ones moved to the loose list.
- **4 fixed.** After 5 replies from one person in 24 hours, words decide and only the address we wrote to is blocked.
- **5 fixed.** Task, deal and "handled" are one transaction. After a failed first delivery a late reply still gets a task, so that no interested reply is lost.
- **6 fixed.** What the database refuses is removed from the summary, and from the reply before it is stored.
- **7 fixed.** Only a reply that itself paused the person resumes them, and not after a click in a sequence that stops on it.
- **8 fixed.** Gemini sees the sender's part of the subject.
- **9** is filed as CAL-216.

## Re-review

Commit 139ba8a, 2026-12-26, same reviewer and method: the real functions and the real worker, fake database, fake Gemini.

**Verdict:** PASS WITH NOTES. Findings 1, 2 and 4 to 8 are fixed, 2 except for one rare case (R1). Finding 3 is fixed for all the harmless sentences
and nearly all the missed requests I listed. Finding 9 is filed as CAL-216. Nothing below has to be done before merging.

- **1 fixed.** *Run:* all my cases now block, also our subject repeated, with "Re:" inside, or only one letter long. Our own words still don't count.
- **2 fixed.** *Run:* a failed block is tried again with the first answer, and Gemini is asked once. A reply that was already judged but not finished is
  acted on.
- **3 fixed as far as needed.** *Run:* the four harmless sentences are now only loose requests, and "retiré de votre liste" matches. See R3.
- **4 fixed.** *Run:* the sixth reply in 24 hours asks no Gemini and blocks only the address we wrote to; older replies don't count. A clear opt-out above
  the limit still blocks that address and stops the person's emails.
- **5 fixed.** *Run:* if the deal fails after the task, nothing is marked as handled, the next try finishes, and a third does nothing. *Read:* nothing
  can make this transaction fail for good: the contact and the lead are looked up again on each try, and without a contact only the deal is left out.
- **6 fixed.** *Read:* the reply's fields and the summary are cleaned before they are saved, so the new first save can't fail for good because of them.
- **7 fixed.** *Run:* a reply that didn't pause the person never resumes them; the branch's test covers the click. Jobs queued by the older version don't
  resume anyone, which is the safe side.
- **8 fixed.** *Run:* the branch's test shows the sender's part of the subject in the prompt.

### Notes

**R1. Low: if the first save fails, the answer is still lost.** `services/notification-service/src/workers/coldReplyWorker.ts:177-180`. *Run:* Gemini says
"unsubscribe", saving that answer fails, and the next try gets "other": no block. This needs a database failure within the seconds of the Gemini request and
a second, different answer. Clear words aren't affected (*run*), and without a text Gemini isn't asked, so it can't happen before CAL-031.
*Fix, with CAL-031:* when the answer is an opt-out and this save fails, carry on with the block, and save the answer at the end together with `handled`.

**R2. Low: "STOP" alone next to other signs is missed.** `services/notification-service/src/lib/optOut.ts:244`. *Run:* "[External] STOP", "STOP / (our subject)",
"(our subject)? STOP", "STOP (was: (our subject))" and "STOP" after an emoji match neither list; "unsubscribe" in those places does count. *Fix:* at both ends of each
part remove everything that isn't a letter or digit, a leading "[External]" or "[EXT]", and a trailing "(was". *Run:* all of them are then found, and our own
subject still isn't. Best done before cold email is switched on, as the subject is all we read until CAL-031.

**R3. Low: French, what is left.** `services/notification-service/src/lib/optOut.ts:120-158`. *Run:*

- "Je veux plus de messages comme celui-ci" (asks for more) is now a clear request (`:147`). Ask for "ne" before "veux" there; without it the loose list already
  has it.
- Still missed by both lists: "Stoppez vos envois", "Arrêtez ça", "Je ne veux plus rien recevoir de vous", "Lâchez-moi".

### Checked, no finding

- **Odd subjects.** *Run:* only the first 2,000 characters are read, so a request after that is missed; no real subject is that long. If a mail program has changed
  our subject (cut it, or changed a quote mark), it counts as the sender's words, as before. That blocks someone only if our own subject reads like an opt-out.
- **English.** *Run:* the new patterns change no answer for the English texts in the branch's tests.
- **Time.** *Run:* 50,000 characters of 42 repeated pieces, each with 15 beginnings and ends: at most 36 ms for both lists. Subjects of 2 million
  characters: under 1 ms.
- **Costs and logs.** *Read:* the budget check still comes before each request; the change adds no log line.

*Run:* all 2,204 tests of notification-service pass, and it typechecks. No off-limits files, secrets, migrations or dependencies.

**Summary:** the two ways to lose an opt-out that blocked this branch are closed, and someone with a reply address can no longer cause unlimited Gemini
requests or blocks. It can be merged. R2 is worth a small change before cold email is switched on, and R1 belongs to CAL-031.

## After the re-review (main session)
R1, R2 and R3 are fixed as proposed, with the reviewer's cases as tests. The reviewer hasn't looked at these three again.
