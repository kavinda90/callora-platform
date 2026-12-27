# CAL-201 — security review

Branch `cal-201-automations`, `git diff origin/main...cal-201-automations` at 78ca2f3. Reviewer: security-reviewer · 2026-12-26
Plan: `docs/plans/CAL-201-automations.md`. Decisions D-012 and D-020. Earlier review: `docs/reviews/CAL-169-4-security.md`.

**Verdict:** PASS WITH NOTES

Turning an automation off stops all its unsent emails, and I found no path around it. I found no way past the opt-out list, no way for one organisation to reach another's automations, and no way to send an email twice. Findings 1 to 5 of the earlier review are solved, except that no trigger is connected yet, which is CAL-213. Nothing here can start an email while the switch is off. No off-limits file, migration or dependency is touched. **Finding 1 should be fixed before automations are switched on, finding 2 before a trigger is connected.**

"Run" means at unit level in a scratch copy, without a database. "Read" means I only read the code. Paths are in `services/notification-service/src/` unless they say otherwise.

## Findings

### 1. Low, before the switch: a cut subject can end in half an emoji, and then the result of the email is never saved
`lib/mergeTags.ts:86`, `workers/emailAutomationWorker.ts:219`

The fix for half an emoji is only in `publicContext`. Two other places cut text without it: a contact's name at 500 characters, and an old draft's subject at 998. Prisma refuses such text before it reaches the database. The subject is saved in `EmailLog` only after the email has gone out.

*Run:* a contact's name with an emoji at the 500th character, and `{{company}}` in the subject. The email went out once. Saving failed each time, and in all 15 later tries as well, because the row for "unknown" holds the same subject. The run stayed `RUNNING`, with no `EmailLog` row and nobody marked for checking (criterion 8, D-012). The person gets nothing further, and no second copy. Turning the automation off does mark the run (read). With an overlong old subject this would happen to everyone in that automation.

**Fix:** put the cut from `publicContext` into one small function, and use it in all three places.

### 2. Low now, Medium once a trigger is connected: waiting triggers can use up the database connections of `io`
`routes/emailMarketing.ts:1330-1355`

Each trigger waits for a switch-off with a connection of its own, for up to 35 seconds. `io` also runs calls and billing with the same connections. No limit is set in the code or the compose files, and Prisma's default is two per processor plus one. If a customer turns off a very large automation while contacts are being added, a handful of waiting triggers takes them all, and calls and billing have to wait (*read, inferred*). Today this can't happen: the only trigger passes no address and returns before the transaction.

**Fix:** in CAL-213, start runs one at a time from a queue, or set a short `lock_timeout` as `billing-service/src/spendCap.ts:68` does and try again later. A trigger must not be lost.

### 3. Low, before a trigger is connected: one failed run keeps the customer's other automations from starting
`routes/emailMarketing.ts:1329-1356`, `lib/automationContext.ts:23`

*Run:* two automations with the same trigger, and creating the first run fails: the second gets none either. Trigger data can cause this. Half an emoji is removed only at the end of a text, not in the middle, and the database also refuses a null character. A contact deleted in the meantime does the same (read).

**Fix:** catch and report the error per automation, and remove both kinds of characters everywhere in the text.

### 4. Low: the comment at the switch doesn't name CAL-213
`lib/marketingSwitches.ts:2-9`

The list of conditions still ends with CAL-169. The text below it says that a trigger needs its own item, but not that the switch has to wait for it. If automations are switched on first, the notice disappears and the page offers four triggers that start nothing.

**Fix:** add CAL-213 to the list.

### 5. Low: some texts on the page
- `routes/emailMarketing/automationSchema.ts:24, 41`: the customer sees "step 0: SEND_EMAIL.subjectOverride is too long". Name the step as the page does, counted from 1.
- `frontend/src/app/(dashboard)/email-marketing/automations/page.tsx:10-18`: if the list can't be loaded, the page also says that automations can't send email yet. Once they are on, that is wrong. Add it to CAL-214, which already covers "No automations yet."
- The page waits 15 seconds for an answer (`frontend/src/lib/api.ts:25`), but turning off may take 30. "We couldn't confirm the change" is then right, but a quick reload can still show it as on.

## The questions

1. **Off stops everything.** Every way a run is made or moved asks for `RUNNING`, and the trigger's lock keeps a new run from slipping past. Nothing in the repository resumes a paused run. The timer, `marketingReset`, blocked organisations and deletion only stop runs. On locks:
   - Changing the automation, the trigger and organisation deletion all lock the automation first and its runs second, so they can't block each other for good.
   - The pause of a blocked organisation and the third sweep statement change many runs without that lock. Postgres may then end one of the two, as the plan says. The timer repeats its own work, and a customer has to click again. Nothing is half done.
2. **Opt-outs.** The address checked and the address sent to are the same variable. *Run:* I put every one of the 65,536 basic characters in five places of an address. 351 forms were accepted, all plain ASCII, and nodemailer sent each to exactly that one address. It only writes the domain in lower case. The list is compared in lower case too.
3. **Tenants.** Both `PATCH` routes, the count, the lock, the template and the contact filter by organisation. Unknown fields such as an organisation id are dropped from the body. The turn query and the third sweep statement work for all organisations by design; the third one also compares the organisation of both rows.
4. **Raw SQL.** All parameterised. A time that isn't a number is skipped and stops nobody else. The priority can't exceed 500, far below BullMQ's limit. A job already waiting keeps its old priority, but a customer's first due run still gets number 1. The turn query reads every running run each minute, including those that wait for months. That is fine at launch size; an index is for later, as the plan says.
5. **Twice, or shown wrongly.** The 12th try, an oversized email after a possible send, and a stopped run with an unknown result all end as `UNKNOWN`, except in finding 1. `UNKNOWN` over a `CANCELED` run of a closed organisation is harmless: it is final and nothing sends from it.
6. **Size.** Old templates and drafts are caught when the email is built. The expressions for tags and addresses take a few milliseconds for 500,000 characters (*run*). An address of several million characters makes the check throw instead of refusing it (*run*). No route passes one, and stored values are cut first. Checking the length before the pattern would settle it. The number of fields in trigger data has no limit: for CAL-213.
7. **Frontend.** The wording matches the server. Stopping works without the count, and a second click does nothing while the first is under way.
8. **Switch off means no email.** *Run:* with the switch off and an active automation with a due run, the worker, the timer and a trigger sent nothing and didn't contact the mail server. The run was paused, the automation switched off, and turning it on was refused by `POST` and `PATCH`. The switch is a constant in the code, and `sendTenantEmail` has only one caller, behind it.

## Notes, no change needed

- **After a suspension:** the runs of a blocked organisation stay paused when it is active again, although the automation is still on. The page doesn't count them. This is older (CAL-124) and errs on the side of not sending.
- **Older:** the template routes still answer with `err.message`. The plan lists this under "Found".

## Tests

I changed 19 of the new conditions one at a time. The unit tests noticed 18. The other one is `organizationId` on the runs in `changeAutomation`; the automation has already been checked by then, so it isn't a hole.

**Run:** the cases above, the 19 changes, and 362 unit tests in six files, all green. **Only read:** the locks, the frontend, the load of the queries. **Not run:** the crash check with its 229 cases (run by the main session and GitHub), a real database, Redis or mail server.

## Summary for the human

Turning an automation off now really stops its emails, also for people partway through, and turning it on again doesn't bring them back. The opt-out list is asked about exactly the address that is used, one large customer no longer holds up the others, and a very large email can't crash calls and billing any more. The change can be merged: automations stay switched off, and nothing in it can send an email. Before they are switched on, one small fix is needed: in a rare case, a very long name with an emoji, an email goes out but its result is never saved. Before a trigger is connected (CAL-213), waiting triggers must not be able to use up the database connections that calls and billing need.

## After the review (main session)
- **1 and 3 fixed:** one function cuts a trigger's data, a contact's fields and an old subject, and leaves out what the database refuses. A run that
  can't be created is reported, and the other automations still get theirs.
- **4 fixed:** CAL-213 is named as a condition.
- **2** is noted in CAL-213, **5** in CAL-214.
