# CAL-169 PR 1 — security review

Branch `cal-169-email-claims`, `git diff 555791a..HEAD` (up to `c63e913`). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-169-email-claims.md`, PR 1 (cold and outreach email)

**Verdict:** PASS WITH NOTES

I found no way to email someone twice for the same step. Finding 1 is about emailing someone who has already replied. The gap is older than this branch, and cold email is off in production, so nobody is affected today. It must be fixed before the switch is turned on, and it's best fixed here: it takes a few lines in the new claim, and I tried them.

No off-limits file, migration or dependency is touched.

"Run" means I ran it: the built `io` bundle in a scratch copy, on Postgres 17 and Redis, with fake Resend, billing and Gemini. "Read" means I only read the code.

## Findings

### Medium

**1. Older: someone who has replied, or whose sequence was paused or deleted, can still be emailed.** `services/notification-service/src/workers/outreachOrchestratorWorker.ts:150-185, 268`, `coldSendAdhoc.ts:268`, `coldSendWorker.ts:190, 377`

The claim reads the opt-out list again, but not the recipient or the sequence. The outreach tick loads up to 250 recipients at once and works through them one by one, without reading them again.

*Run,* number of emails that went out after the change:

| Change | Outreach, 2nd and 3rd person of a tick, changed while the 1st email is with Resend | Outreach, between the checks and the claim | Cold, between the checks and the claim |
|---|---|---|---|
| Recipient replied | **2 of 2** | **1 of 1** | **1 of 1** |
| Recipient set to unsubscribed, without an entry on the opt-out list | **2 of 2** | **1 of 1** | **1 of 1** |
| Sequence paused | **2 of 2** | **1 of 1** | **1 of 1** |
| Sequence deleted | **2 of 2** | **1 of 1** | **1 of 1** |

- **Failure case:** a person answers "please stop writing to me". Inbound replies arrive without their text (`lib/coldEmailAi.ts:132`), so they are never recognised as an opt-out. The recipient only becomes `REPLIED`, and the opt-out list stays empty. If a tick has already loaded them, they still get the next email. One request can take 30 seconds, so with a slow Resend a tick of 250 can last up to two hours (read). For cold email the gap is the spend-cap request plus the AI opener; neither has a time limit.
- **Fix:** in the `record` callback of both `claimEmails` calls, read the recipient again (`ACTIVE`, same step, sequence `RUNNING` and not deleted) and throw if it's gone, so that the claim is undone. With this, every number in the table is 0 and all 88 cases of `repeat-emails.check.mjs` pass. Use a plain read: an `updateMany` there blocks on the locks that 8 of the cases hold. Also read the recipient again at the start of each turn of the outreach loop, so that no spend cap or opener is used for nothing. Add the table's cases to the check.

### Low

**2. New: above about 32,000 unknown emails in a week, the timer stops marking rows.** `workers/emailSweep.ts:19-37`

It loads every unknown attempt of the last 7 days each minute and passes all ids of one organisation in a single query.

| Unknown attempts, one organisation | Result (run) | Peak memory of the process, timer every 4 s |
|---|---|---|
| none | | 129 MB |
| 30,000 | marked | 236 MB |
| 40,000 | **the query fails on every run**, nothing is marked | not measured |
| 100,000 | **the same** | 464 MB; the container may use 512 MB |

- **Failure case:** Resend answers 500 for some hours. The tick queues up to 250 cold emails a minute, so 40,000 takes under three hours. After that, sends left behind by a crash stay `QUEUED`, and the customer doesn't see that they are unknown. One organisation's failure also stops those after it. Nobody is emailed twice, because the claims still expire. PR 3 will add many more attempts.
- **Fix:** one `UPDATE … FROM "ContactAttempt"` per table with tagged `$executeRaw`, joined on id **and** organisation. Tried: 100,000 marked at the first look, with 132 MB in use afterwards. One unit test of the timer needs changing, because the fake database can't run raw SQL.

**3. Partly new: retries use up the spend cap although nothing is sent.** `coldSendWorker.ts:302`, `coldSendAdhoc.ts:203, 307, 334`

The cap is reserved on every try and never given back. The customer's calls use the same cap.

| Case, five rounds (run) | Reserved | Sent | Next try |
|---|---|---|---|
| 429, cold or outreach | 5 | 0 | 30 min |
| Outreach, allowance used up (older) | 5 | 0 | 5 min |
| Outreach, blocked by the spam check (older) | 5, and 5 extra `ColdSend` and step rows | 0 | 5 min, for good |

Cold email pauses the sequence in the last two cases, so it reserves once.

- **Failure case:** our Resend key is refused for a day. 1,000 recipients try 48 times at 1 cent each: $480 of the customer's cap is gone, and their calls stop. Today `io` can't reach billing in production, so nothing is reserved there until CAL-180 is done.
- **Also** (read): the tick handles 250 cold recipients a minute, oldest first, for all customers together. From about 7,500 recipients retrying every 30 minutes, it is always full, and everyone else's email is late. This is better than before, when a failed job kept its place for good.
- **Fix:** pause the outreach sequence after a spam block or a used-up allowance, as cold email does. Call `assertEmailQuota` before the cap. Reserve only once per attempt, or add a way to give back. After a 401 or 403, stop trying for everyone for a while instead of per recipient. This belongs with the open decision about the 30 minutes.

**4. Partly new: an AI opener that can't be kept is paid for again on each try.** `coldSendWorker.ts:322-333`, `coldSendAdhoc.ts:215-225`, `lib/coldEmailAi.ts:88`

- *Run,* Gemini gives an empty text and Resend a 429: four tries, four paid Gemini calls.
- *Run,* the cut at 220 characters falls inside an emoji: Postgres refuses the text, the job fails before the email, and four tries cost four Gemini calls. Cold email doesn't move the date, so this repeats **every minute** and each time reserves the spend cap. The outreach recipient waits 30 minutes. It takes an emoji at exactly that place, so it is rare.
- **Failure case:** one such recipient in a cold sequence costs up to 1,440 Gemini calls and $14 of the spend cap a day, until the text happens to come out differently.
- **Fix:** cut with `[...text].slice(0, 220).join("")`, store an empty opener too, and test for "no opener stored" instead of "empty". If a cold job throws, move the recipient 30 minutes ahead, as outreach does.

**5. New: gaps in the tests.** See "Breaking the code".

### Notes, no change needed for this part

- **An outage at Resend holds people for good.** Every 500 marks a recipient as unknown and keeps the unit, as D-012 wants. A few bad hours could end the sequences of thousands of people. Resend accepts an `Idempotency-Key` for about a day (from memory, not checked). With the attempt's id as the key, a 500 or a timeout could be asked again safely. Worth a backlog item before the switch.
- **A missing index.** The first email of each outreach address looks for older attempts by address (`coldSendAdhoc.ts:149`). With 500,000 attempts that reads the whole table: 21 ms (run). Fine now; add an index with the next migration.
- **Month change, older** (read). `claimStep` stores its time just before `chargeInTx` picks the month. If midnight on the last day falls between them, a refund goes to the wrong month and could make it -1. The gap is milliseconds, or as long as the claim waits for a lock.
- **`UNSUBSCRIBED` for any reason on the list.** An outreach recipient whose address bounced is now shown as unsubscribed and gets no later call either. Before, they were stuck at that step, so no call is lost.

## The questions

**1. Twice, or after an opt-out**
- `repeat-emails.check.mjs`: 88 of 88 cases pass in 52 s (run).
- An entry on the opt-out list is respected up to the claim, also a global one, and also after a restart. A suspended or closed organisation is refused inside the claim (run). The switch is read when the process starts and can't change while it runs.
- An unknown claim is never claimed again, so a slow live send and the timer can't cause a second email. A late answer still changes it to sent (run).
- Old and new job ids lead to the same claim (run). A row that the old code left behind holds the recipient (run). If old and new processes really ran side by side, the old one wouldn't know the claims; the deploy replaces the container, and email is off.
- **The last commit is right.** Both ways to find an opt-out, before and inside the claim, end in `UNSUBSCRIBED`. The status exists in the database, and a reply saved meanwhile isn't overwritten, because the write needs `ACTIVE`.

**2. What counts as "not sent"**
- 1,500 rounds with real connections: closed, reset, cut in the body, redirected or answered with 500, some while the server was going away, with several requests at once. No request that reached the server was treated as "not sent", except those it had answered with 429 (run).
- Everything unlisted is unknown. A redirect isn't followed. The status of a refusal counts even if its text is lost, which is right.

**3. Tenant isolation**
- The organisation comes from our own row. A job that names another organisation does nothing (run). Step keys hold our own ids, so two organisations can't share one.
- The timer works for all organisations, but changes a row only if its organisation matches the attempt's.
- The recipients route answers 404 for another organisation's sequence (run).

**4. Quota and spend cap:** findings 3 and 4. The unit is taken in the same transaction as the claim and given back at most once. In every case the usage matched the accepted and unknown attempts (run). Without a claim there is no request.

**5. Logs and answers:** no address or step key in the logs of any case (run). `reportError` writes only name, code and place. Resend's text for a refusal for good is stored in `ColdSend.errorMessage`, as before; no route returns it (read). The new field in the recipients list is only a time.

**6. Load:** findings 2 and 3. Held recipients have no next date, so they take no place in a tick. In an outreach tick a slow Resend also delays other customers' calls, because everything runs one after another (older, read). The new time limit makes this better than before.

**7. CI and preload:** the preload stops unless the check starts it, and refuses every host that isn't local. The images copy only `shared`, `services` and `bundles`, never `tests`. The check refuses databases that aren't on localhost and works on its own copies. `deploy.yml` is untouched.

## Breaking the code

19 breaks in notification-service, one at a time. The most relevant unit tests noticed 12. I ran the crash check on the other 7: it noticed one, the opted-out recipient left `ACTIVE`. Not noticed by either:

| Break | Matters? |
|---|---|
| No allowance check before the outreach opener | Yes: Gemini is paid for an email that can't be sent |
| Claims expire after 10 s instead of 120 s | Yes: the limit must stay above the 30 s of a request. No second email, but live sends would show as unknown |
| The opener is saved without the organisation | A little: the id comes from our own row |
| The list of unknown sends is read without the organisation | A little: the sequence is checked first |
| The attempt is looked up without the organisation | No: the key is unique |
| A cut 2xx answer isn't thrown | No: it is unknown either way |

**Fix:** a test for each of the first two.

## What was run and what was only read

- **Run:** the built bundle on Postgres 17 with all migrations; the crash check; 30 cases of my own; the breaks; the fixes for findings 1 and 2; `npm run test:all` (passes); the frontend's type check (clean).
- **Only read:** the page in a browser, `ci.yml` on GitHub, Linux memory limits, and the fixes for findings 3 and 4.
- **Not checked:** what the real Resend does, for example whether a 4xx always means nothing was sent. I used Node 22; CI uses Node 20. ESLint shows 6 errors in the two changed frontend files; I didn't compare them with the old code.
- **The known points** you listed: none is worse than described, except that the 30-minute retry also uses up the spend cap (finding 3).

The databases, Redis and the scratch copy are deleted.

## Summary for the human

The main promise holds: I couldn't get a cold or outreach email sent twice for the same step, whatever I killed, delayed or cut, and nobody on the opt-out list was emailed. One older gap should be closed before cold email is ever turned on: someone who has just replied, or whose sequence was just paused, can still get the next email, because only the opt-out list is checked at the last moment. The fix is a few lines, and I tried it. The smaller points are a cleanup timer that stops working after a very large outage, and retries that use up a customer's spending limit without sending anything.

## After the review (main session)

- **1 fixed.** The claim reads the recipient and the sequence again inside its transaction, for cold and outreach, and is undone if either changed. The outreach tick reads each recipient again before its step, also before a call. It also checks the sending window at that moment, not with the time the tick started.
- **2 fixed.** One joined `UPDATE` per table, on id and organisation.
- **3 partly fixed.** The allowance is checked before the spend cap is reserved. Outreach pauses the sequence when the allowance is used up or the spam check blocks, as cold email does. Still open, with the decision on the 30-minute retry: a 429, 401 or 403 reserves the cap on each try, and many retrying recipients can fill the cold tick. Both go to the backlog as conditions for turning the switch on.
- **4 fixed.** The opener is cut by character, an empty one is kept, and a cold job that fails is tried again after 30 minutes instead of every minute.
- **5 fixed.** Tests for both gaps.
- Notes: `Idempotency-Key`, the index on the address and the month change go to the backlog.

The crash check now has 97 cases and passes.

## Re-review

Commit `0bef929`. Reviewer: security-reviewer · 2026-12-26

**Verdict:** PASS WITH NOTES

Findings 1, 2, 4 and 5 are fixed, and 3 in part, as described above. I found no way to email someone after a reply, a pause or a deletion that was saved before the claim. The fix for finding 3 brings a new problem, A: one person's data can stop a whole outreach sequence for good. It harms no recipient, and email is off, so it needn't stop the merge. Fix it before the switch; it takes a few lines, and I tried them.

### Findings

**A. Medium, new for outreach, older for cold email: one person whose data looks like spam blocks the whole sequence.** `services/notification-service/src/workers/coldSendAdhoc.ts:131, 355`, `coldSendWorker.ts:458`

The comment says that everyone else would be refused too. That isn't so if the words come from the person's own data or from the AI opener.

- *Run:* three recipients, a harmless text with `{{businessName}}`, and the first business is called "Viagra Direct". The sequence was paused. I resumed it four times: nobody got an email, the same person was looked at first each time, and each round reserved the spend cap. The result was the same for cold email.
- **Failure case:** a customer mails 500 businesses, and one name plus the text reaches the spam limit. The other 499 get neither emails nor calls. Resuming doesn't help, and there is no route to remove that one person. Before this commit, outreach put that person off for 5 minutes and went on with the others (read).
- **Fix:** if the check blocks, check the text again without the person's data (`vars: {}`). If it is blocked then too, pause the sequence. If not, only stop this person (`STOPPED` for outreach, `SKIPPED` for cold email). Tried: the other two got their email, the sequence went on running, and all 1,472 unit tests passed. Add a case for it.

**B. Low, new: a short Gemini outage removes the opener for good.** `coldSendWorker.ts:342`, `coldSendAdhoc.ts:226`, `lib/coldEmailAi.ts`

`generateOpener` also returns an empty text if our key can't be read or Gemini fails. That is now kept too.
- *Run:* Gemini answers 503 once. The first email goes out without an opener, as before. The second step doesn't ask Gemini again, although it is back.
- **Failure case:** ten bad minutes at Gemini, and everyone handled in that time gets all their later emails without the personal sentence the customer chose. The customer isn't told.
- **Fix:** return `null` for "couldn't ask" and don't keep that. Keep an empty text only if Gemini answered.

**C. Low, new: the notification service no longer typechecks once the generated client is in `shared/dist`.** `src/__tests__/emailClaim.test.ts:128`
- *Run:* `npm run build` in the service ends with an error (TS2349), because `updateMany` is called on one of two different tables. Without the copied client it passes. CI and the Docker images copy the client after the build, so they aren't affected.
- **Failure case:** a developer prepares the crash check as its header says, builds again, and gets an error.
- **Fix:** write the two `updateMany` calls separately.

**D. Low, new: two gaps in the tests.**
- The unit test "the timer … marks only QUEUED rows of the same organisation" now tests its own helper, not the SQL. Five breaks of the SQL passed it. The crash check noticed the ones for organisation, state and status, so the proof is there, but not in the unit test. Its name should say so. A time that is 9 hours off went unnoticed by both; with a limit of 7 days it hardly matters.
- Nothing notices if the sending window is again checked with the time the tick started. Emails could then go out after closing time in a long tick.

### Notes, no change needed

- **An out-of-office reply during the checks** moves a cold recipient 7 days ahead, but the job under way still sends at once (run). If the job fails instead, the new catch sets 30 minutes in place of the 7 days (run). Replies arrive without their text today, so they are never recognised as out-of-office. To close it, also compare the date with the one the job read, in the claim and in the catch.
- **A used-up email allowance now stops the calls of a mixed sequence too,** until someone resumes it. That is safe, but the outreach page doesn't say why it is paused; only the audit log does (read). Worth telling the customer.
- **If the database fails in the new catch,** its error replaces the first one in the report. Something is always reported.
- **A call** is ordered right after the new look at the recipient. calling-service checks the do-not-call list and the organisation, but not the recipient's status. A reply in that last moment is missed (read).

### The questions

**1. The new look at the recipient** (run)
- Reply, pause and deletion between the checks and the claim: no email, no claim, no unit.
- A reply or a pause while a tick waits for someone else's answer: nobody after that is emailed or called, and `WAIT` steps don't move on.
- Paused in the middle of a tick and resumed: all four people got each email once. The call and the `WAIT` step also went on after resuming.
- Two rows with one address still get one email, and both move on.
- The look comes last in the transaction, after the wait for the usage row, so it sees changes saved during that wait.

**2. The new catch**
- It can't touch a later step, a held recipient or someone who has replied: it needs `ACTIVE`, the same step and a date. Removing the check for a date is noticed by a unit test, and so is hiding the error.
- If saving a result fails three times, the recipient is due again after 30 minutes. By then the claim is unknown and holds them.

**3. The two updates**
- 2,000 late "sent" results while two timers ran without a pause: none lost, no deadlock, no error (run). The timer locks only the send's row, and looks at its status again after waiting.
- The time is right: with Postgres set to Tokyo time, all 97 cases pass. The status texts fit the column types.
- With 400,000 sends and 100,000 unknown attempts: 4 s to mark them all, then 0.1 s a minute.

**4. Pausing the sequence:** finding A. With a used-up allowance, resuming pauses it again at the next tick with one audit row each time. Nothing is reserved or generated (run).

**5. Keeping an empty opener:** finding B. An empty answer that was paid for isn't paid for again.

**6. The tests:** finding D. `$executeRaw` in the fake database only passes the text on, so it proves nothing about the SQL. The other new unit tests do what they say: six of the twelve breaks were noticed by them, among them each of the three new looks at the recipient.

### What was run and what was only read

- **Run:** the built bundle on Postgres 17 and Redis with fake vendors; the crash check (97 of 97, 54 s); 12 cases of my own; the race and size tests of the timer; 12 breaks; the fix for A; `npm run test:all` (passes).
- **Only read:** the pages, and the fixes for B, C and D.
- **Not checked:** the real Resend, Gemini and Vapi, Node 20, CI on GitHub, and Linux memory. For the call steps I counted the requests to a stand-in for calling-service.

The databases, Redis and the scratch copy are deleted.

### Summary for the human

The important gap is closed: after a reply, a pause or a deletion, the next email isn't sent and the next call isn't ordered. The cleanup timer now copes with very large outages. One new problem should be fixed before email is turned on: if a single person's data looks like spam, the whole outreach sequence stops, and resuming doesn't help. The fix is small, and I tried it. The rest is minor: a short Gemini outage costs people their personal opening sentence, and a few tests need tidying.

## After the re-review (main session)

- **A fixed** as proposed: if the text is harmless without the person's own data, only that person is stopped. A case for cold and outreach in the crash check (99 cases now, all pass).
- **B fixed.** An opener is kept only if Gemini answered.
- **C fixed.** The service typechecks with and without the copied client.
- **D fixed.** The unit test's name and comment say what it proves, and a test closes the sending window in the middle of a tick.
- From the notes, for the backlog (CAL-191): the outreach page doesn't say why a sequence is paused; an out-of-office reply during the checks (matters once replies arrive with their text, CAL-181).
- **Checked by the security-reviewer, commit `3be90fa`: A to D are closed.** Run: the crash check (100 of 100, with PR 2), `npm run test:all`, the typecheck with the copied client, and breaks of B and of the window test, which the unit tests notice.
- **One small gap is left of A (low).** If the spam words are in everyone's data, for example the same `offer` column in the whole file, each person counts as an exception. Run with six recipients: all six were stopped for good, each reserved the spend cap, and the sequence went on "running" (`coldSendWorker.ts:461`, `coldSendAdhoc.ts:358`). A whole list can be used up this way without a message to the customer. Fix: pause the sequence after a few such stops, for example three on one day. This can go to the backlog as a condition for the switch.
