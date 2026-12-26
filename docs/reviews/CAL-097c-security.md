# CAL-097 part 3 — security review

Branch `cal-097c-admin-ghl`, commit `4602264` only. Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-097-phone-optouts.md`, tasks 6 and 7, and the admin do-not-call page of task 8

**Verdict:** PASS WITH NOTES

Fix finding 1 before merging: a few GoHighLevel replies at once can use more memory than the core container has. Findings 2 and 3 are small and in the same file, so they are best fixed with it.

An entry on the platform list never got shorter or lost its source and date in any test. Replies don't reach another organisation. No off-limits file, migration or dependency is touched.

"Run" means I ran it: the built services in a scratch copy, on a real Postgres 17. "Read" means I only read the code.

## Findings

### Medium

**1. New: every reply loads all active recipients, so a few at once can kill the core container.** `services/crm-service/src/services/ghlSync.ts:500-512`

*Run,* one organisation with 50,000 active recipients, on macOS:

| Replies at once | Time, old code | Time, new code | Longest freeze of the process | Peak memory of the process |
|---|---|---|---|---|
| 1 | 11 ms | 170 ms | 0.1 s | 230 MB |
| 5 | not run | 0.5 s | 0.2 to 0.4 s | 535 MB |
| 20 | not run | 1.8 s | 1.1 to 1.5 s | 860 to 960 MB |
| 50 | 50 ms | 4.1 s | 2.1 to 2.4 s | 980 to 1,175 MB |

The process starts at about 90 MB. The extra memory is mostly outside the JavaScript heap, so `--max-old-space-size` doesn't limit it. The exact numbers may differ on Linux.

- **Failure case:** a customer sends a text message to many contacts from GoHighLevel, and five answers arrive together. The core container may use 512 MB (`docker-compose.compact.yml:34`) and also runs campaigns, leads and all workers. It is stopped and restarts. The webhook has already answered 202 (`routes/ghlPublic.ts:182-191`), so those replies are lost, and people who answered keep getting calls and emails.
- **Fix:** let Postgres choose the candidates, then keep the check in code. The comment says the database can't compare numbers, but `shared/src/blacklist.ts` does exactly that. The same expression on these 50,000 rows took 75 ms and returns only matches (run as a query, not built into the code). Keep `organizationId`, the status and `stopOnReply` in that query.

### Low

**2. New wording on an old gap: "already on the list" for a number that isn't.** `services/platform-service/src/routes/dnc.ts:51-60, 93`
If the entry is deleted between the failed `create` and the `updateMany`, the count is 0, which the code reads as "already".
- *Run:* an entry that expires, locked and deleted by another connection in that moment. Answer: 409 "This number is already on the list." The list was empty and `findOptOut` found nothing.
- **Failure case:** one admin removes an entry while another adds the same number for a new complaint. The second one is told it is there and stops. The window is a few milliseconds.
- **Fix:** if the count is 0, look for the entry, and start again if it is gone.

**3. Older, now also for extending: a change is confirmed even if its audit row can't be written.** `services/platform-service/src/lib/audit.ts:26`, `dnc.ts:85, 109`
`writeAudit` catches its own error. CLAUDE.md §4.7 asks for an audit row for every platform change.
- *Run,* without the audit table: adding answered 201, extending 200 and deleting 200. All three changes were made, and only a log line without the number is left.
- **Failure case:** for an extension, the audit row is the only place with the new request's source and date. If it is lost, so is that proof.
- **Fix:** write the entry and the audit row in one transaction. I tried this together with fix 2 (`createMany` with `skipDuplicates`, `updateMany`, a look-up, up to three tries): adding and extending then answer 500 and change nothing, and the case in finding 2 answers 201 and blocks. One test needs changing, because it makes `create` fail. I didn't change deleting. It needs the same.

**4. New: identical text that isn't a readable number no longer matches.** `ghlSync.ts:495-512`

*Run:* contact and recipient have the same phone text, and the email doesn't match:

| Phone on both sides | Before | Now |
|---|---|---|
| `020 7946 0958` | stopped | **goes on** |
| `555-0101` | stopped | **goes on** |
| `415-555-0101 / 415-555-0102` | stopped | **goes on** |

- **Failure case:** the person answers and still gets the sequence's emails. Calls to such a number are refused anyway.
- This only concerns recipients saved before part 2, which refuses such numbers. A test now fixes the new behaviour (`ghlReplyPhones.test.ts`, "without a readable number").
- **Fix:** also accept equal, non-empty text, and change that test.

**5. New: the page names only the first number when a text means two.** `dnc.ts:94-96`, `frontend/src/app/admin/dnc/AddDncForm.tsx`
- *Run:* `+49 30 1234 ext 5` blocks `+49301234` and `+493012345` for all customers. The answer and the page mention only `+49301234`.
- **Failure case:** a second person's number is blocked everywhere, and the admin doesn't know. It is in the list and the audit log. Blocking both is what the plan wants.
- **Fix:** return and show all numbers.

**6. New: gaps in the tests.** See the list under "Breaking the code". The most important: nothing notices if only the first of two numbers is blocked, or if a reply finds a contact of another organisation.

### Notes, no change needed for this part

- **Extensions, new.** A reply from a contact `... ext 5` now also stops recipients saved with the main number or `ext 6` (run). Colleagues behind one switchboard are stopped together. This errs on the safe side and stays within the organisation.
- **Deleting, older.** The audit row for a removal has the number, but not the entry's source and date, so the proof is gone. Add this to CAL-185.
- **Two numbers as one, older.** `+44 20 7946 0958 / 59` is read as `+44207946095859` (run). The page shows the number as read, so the admin can see it.
- **A source of only spaces, new form on an old check.** It is refused without a text for the reader, so the page shows a general error. Nothing is saved and nothing false is said (run).

## The five questions

**1. The platform list** (run, except where stated)
- 1,448 generated numbers from 16 country codes, in five ways of writing: `findOptOut` blocked the number in the answer every time.
- 300 rounds of three requests at once (for good, one day, five days; in a third of them a spoken opt-out instead of the "for good" request): the entry was always for good at the end, with no error 500. An admin's request that waited while the entry was made permanent didn't shorten it.
- Entries in an old form (`4155550101`, `0014155550101`, one with an extension stuck on) get a second, correct entry next to them. The old one stays. After removing the correct one, the old one still blocks.
- Only finding 2 gives a wrong answer.

**2. GoHighLevel replies:** findings 1 and 4. The other organisation's identical recipient was never touched in 14 pairs. More people are stopped than before: other ways of writing the number, and emails with capitals or spaces on the contact. Recipient emails have been saved in small letters since the first version (read in the git history), so comparing in small letters loses nobody.

**3. The admin page** (the real Server Action against a local server, with Next.js's cookie, redirect and cache functions replaced)
- Without a login it redirects and sends no request. A 401 also redirects to the login.
- The API's text is shown as normal React text, never as HTML (read).
- `platformFetch`: the message in errors is the same as before. Only `explanation` is added, and only if it is text. Answers that are HTML, `null` or an object are handled. Of the platform routes, only `dnc.ts` sends an `explanation`, and only `addDncAction` uses it, so other pages behave as before.
- The platform login stays separate from the customer login. Only the error class is shared.

**4. Phone numbers in logs:** none in the platform route's own log lines or in the shared error report, also with a missing table (run). The old code logged Prisma's text, which can contain the number, so this is better than before. The number is in the audit log, as intended, and in the answer to the admin. `ghlSync.ts` logs no number (read).

**5. `fake-org-db.ts`:** the change makes it stricter. `create` now fails on a duplicate, as Postgres does. It applies to three tables, whose keys match the schema and can't be empty. All test suites pass with it, and `dncPhones.test.ts` fails without it. It hides nothing. One older difference: deleting a missing row doesn't fail in the fake, so it can't show the 404.

## Breaking the code

28 breaks in the two services, one at a time, each against that service's tests: 18 were noticed. Not noticed:

| Break | File |
|---|---|
| Only the first of two numbers is blocked | `dnc.ts` |
| 409 if only one of two numbers is already there | `dnc.ts` |
| The answer names the last number instead of the first | `dnc.ts` |
| The audit row has no source and expiry | `dnc.ts` |
| Deleting writes another audit action | `dnc.ts` |
| Deleting a missing entry answers "ok" | `dnc.ts` |
| Recipients that are `PENDING` aren't stopped | `ghlSync.ts` |
| The contact is looked up without the organisation | `ghlSync.ts` |
| Only the first meaning of a phone text is compared | `ghlSync.ts` |

A tenth, not trimming the contact's email, also went unnoticed. It matters little. The frontend has no tests (CAL-184).

## What was run and what was only read

- **Run:** both services built, on Postgres 17 with all migrations; the timings and memory; old against new reply code; the Server Action; the breaks; the fix for findings 2 and 3. All test suites pass. In my copy three root test files first failed, only because it had no git repository, and passed once it had one. The frontend's type check is clean. ESLint shows three `any` errors in the changed files, all older.
- **Only read:** the page in a browser, the signature check of the webhook (unchanged), Caddy's logs, and Linux memory limits.

The database and the scratch copy are deleted.

## Summary for the human

This part does what the plan asks: the platform do-not-call list accepts a number however it is typed, a block can only get longer, and a reply through GoHighLevel stops the right person even if the number was written differently. One thing should be fixed before merging: each reply now loads all of a customer's active recipients, and with 50,000 of them, five replies at the same moment could crash the container that also runs campaigns. The database can do that comparison instead. The smaller points are a rare wrong "already on the list" and changes that are confirmed although their audit row failed. I tried one small fix for adding and extending that solves both.

## After the review (main session)
- **1:** fixed. Postgres picks the candidates by digits; the parser then drops numbers that only end the same.
- **2, 3:** fixed for adding, extending and removing: the change and its audit row are one transaction, and "already on the list" is said only after the entry was read. A removal's audit row keeps the entry's source and date.
- **4:** fixed. Equal text matches as before.
- **5:** fixed. Every blocked number is named.
- **6:** tests for each gap listed. `opt-outs.check.mjs` runs both on a real Postgres, also twelve adds and removals at once.

## Re-review

Commit `66a6339`. Reviewer: security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES. Findings 1 to 5 are fixed, and nothing here has to stop the merge. A and B below are a few lines; I tried both.

### Findings, all low and new

**A. Two adds at once can block each other and end in an error.** `services/platform-service/src/routes/dnc.ts:86`
The numbers are locked in the order they are read. `+49 30 1234 ext 5` gives `+49301234`, then `+493012345`. The same with a full-width `５` stuck to the end gives them the other way round.
- *Run:* four such requests at once, 200 rounds: 435 of 800 answered 500 after a Postgres deadlock of about a second. The list was always right afterwards, and the answer is true. It takes unusual text, so this is rare.
- **Fix:** sort the numbers before the loop. With that: no error in 40 rounds, against 90 of 160 requests before.

**B. "Already on the list" can still promise too much.** `dnc.ts:61`
The last look-up only asks whether an entry exists, not how long it lasts.
- *Run,* with the moment forced: the entry was permanent, then someone removed it and added it again for one minute, all between two statements of a request to block for good. Answer: 409, but the block ends after a minute. By chance this is very unlikely.
- **Fix:** answer "already" only if the entry is permanent or lasts at least as long as asked. Otherwise try again.

**C. No test notices if the change isn't undone with its audit row.** `services/platform-service/src/__tests__/dncPhones.test.ts`, "without an audit row"
The test counts that one transaction was opened. If the entry is written outside it, the unit tests and `opt-outs.check.mjs` both pass (run). The code itself is right, see below.
- **Fix:** in `opt-outs.check.mjs`, make the audit row fail with a trigger and check that the entry is unchanged.

**D. A few odd texts no longer stop a recipient.** `services/crm-service/src/services/ghlSync.ts:478-515`
Only recipients saved before part 2 can have such texts, and none of them can be called. No change needed.
- Stopped by the first version of this part, not now: a footnote mark inside the number (`+1202² 2841534`), or two zeros after the country code of a very short number.
- Stopped by the code before this part, not now: an unreadable number with the same spaces around it on both sides, because the contact's text is now trimmed.

### What I checked

**GoHighLevel replies** (run)
- About 3,900 pairs of contact and recipient texts in 15 ways of writing, against both earlier versions, twice. Apart from D, everyone stopped before is still stopped. No recipient that can be called was missed.
- The other organisation's recipients with the same numbers were never touched. Removing the organisation, the status or `stopOnReply` from the raw query makes `opt-outs.check.mjs` fail.
- 50,000 active recipients, on macOS:

| Replies at once | Time | Longest freeze | Memory of the process |
|---|---|---|---|
| 1 | 82 ms (first version 170 ms) | 1 ms | 95 MB |
| 5 | 89 ms | 1 ms | 96 MB |
| 20 | 229 ms | 16 ms | 99 MB |
| 100 | 1.1 s | 14 ms | 108 MB |

The work is now in Postgres. With 100 at once, single queries took up to a second and wait for a free connection.

**Platform list** (run, real Postgres)
- 300 rounds of adds with different ends for a text that means two numbers, with spoken opt-outs in between: every entry ended up permanent, with the spoken opt-out as its source. No spoken opt-out failed.
- 180 rounds of adds and removals at once: the audit rows always matched the entries, with no error.
- A failed audit row undoes everything: adding two numbers where the second row fails left no entry and no audit row. Extending and removing answered 500 and changed nothing.
- A removal's audit row has the source, the date and the end. The page and the answer name both numbers.

**`fake-org-db.ts`:** `delete` now fails on a missing row and returns the row, as Prisma does. `create` fails on a duplicate. Both are stricter and hide nothing. The fake's `$transaction` doesn't undo anything, which is why C needs a real Postgres.

**Tests:** all suites, `opt-outs.check.mjs` (27 cases) and the frontend's type check pass.

**Only read:** the page itself (not opened in a browser), `ci.yml` (it builds the two services the check now needs), and Linux memory. If the frontend is deployed before the platform service, adding a number works but the page shows an error, because the old answer has no `blocked`.

## After the re-review (main session)
- **A, B, C:** fixed: numbers are locked in one order, "already" looks at how long the entry lasts, and `opt-outs.check.mjs` makes the audit row fail.
- **D:** left as it is.
