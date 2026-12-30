# CAL-278 security review: audit rows for the AI caller, call configuration, contacts and GoHighLevel

**Verdict: PASS WITH NOTES.** No script, phone number or token reaches a row, and every row belongs to the right customer. Fix finding 1 soon, better before merging: some changes to the call configuration can be made without a row.

Branch `cal-278-audit-rows`, commit 9675944, reviewed 2026-12-29 against `origin/main` (5b8ab74).
Run: all tests of calling-service (1,807), campaign-service (651), crm-service (398, 5 skipped) and the root tests (1,782), all pass; type checks of the three services, clean. Finding 1 was confirmed with a small test server, without a database, and removed afterwards.
Not run: anything with a real database, so the row lock was checked by reading.

## What was checked

| Question | Result |
|---|---|
| Tenant isolation | Good. The organisation and the user come from the verified sign-in. A change to another customer's item answers 404 and leaves no row |
| Scripts, numbers, tokens, personal data | None. The call configuration and GoHighLevel rows hold field names only; a deleted contact only its ID. The AI caller's name and company are written on purpose, before and after |
| Field names chosen by the caller | Can't get in. The checks drop unknown fields before the names are read, and for the GoHighLevel field map only the outer names are used |
| Changing routes of `callConfig.ts` | All covered: hours, prices, transfer numbers, prompts, numbers with quarantine, removing a calendar. Left out with a reason: undoing an opt-out (has its own row), starting a calendar connection. Test runs of a script and indexing a transcript change no setting. A finished calendar connection has no row yet (CAL-308) |
| Operators | Marked everywhere, through the shared `customerAudit` |
| The row can't be written | AI caller: nothing is saved. Everything else: the change stays and only an error is logged, as with the older rows |
| Row lock in `settings.ts` | Good. The organisation is locked first, as in the team, webhook and deletion code, so I see no deadlock. This kind of lock doesn't hold up new rows that point to the organisation. Sign-up steps use it too, and leave no row |
| Export | The rows aren't in it. The page about the customer's data already says so for the audit log |
| Deletion | The rows are kept for 7 years like the rest of the audit log (D-033). See 3 |

## Findings

### 1. Medium: some changes to the call configuration leave no row
`services/calling-service/src/lib/auditChanges.ts:22`, `services/calling-service/src/lib/auditChanges.ts:33`

Two causes, both confirmed:
- The middleware compares the address more strictly than Express does. A spelling that Express accepts can miss the list, and the change is then made without a row.
- The row is written on `finish`, which doesn't come if the connection is cut before the answer. The change is made all the same.

*Scenario:* a team member changes a transfer number or the hours and doesn't want to be seen, or a slow request is cut off by accident. The log, which should show it, has nothing. No other customer's data is affected.
*Fix:* compare the first part in small letters, and write the row when the route ends its answer (wrap `res.end`) instead of on `finish`. Test both cases.

### 2. Low: rows that say more or less than what happened
`services/calling-service/src/lib/auditChanges.ts:39`, `services/crm-service/src/routes/ghl.ts:78`, `services/crm-service/src/routes/ghl.ts:150`

- `fields` lists what was sent, not what changed. The AI caller's row does compare. A form that sends everything names every field, and an empty change also leaves a row.
- An import from GoHighLevel leaves a row even without a connection, when nothing is imported. If it stops halfway, there is no row, although contacts were added.

*Fix:* say "sent" in the comment, or compare with the old values. Write the import's row before it starts, and only with a connection.

### 3. Low: the AI caller's old names stay for 7 years after a deletion
`services/campaign-service/src/routes/settings.ts:32`

Deleting a customer resets the AI caller's name and company, but the audit rows keep the earlier ones. The name can be that of a real employee. The 7 years are decided and stated on the page about the customer's data, so this is only a new kind of content in them.
*Fix:* remove these values from the rows when a customer is deleted, or have the lawyer confirm that they may stay (with CAL-263).

## Do the tests prove what they say?

- **AI caller:** yes. Names before and after, no script or number, no row without a change, operator marked, and nothing saved if the row fails. The fake database has no locks, so two changes at once aren't tested.
- **Contacts:** yes, including another customer's contact.
- **Call configuration:** only the middleware, on a stand-in server. No test sends a change through the real routes, so nothing proves that it is connected there, that unknown field names are dropped, or that a new route gets a row.
- **GoHighLevel:** no test for any of the four rows.

## Recheck of CAL-298 on main (5b8ab74)

- **1:** fixed. The answer is `vendor_unavailable`, so a campaign stops after 20 rounds that did nothing. At most about $10 of the limit is reserved without a call. Giving it back is CAL-307, and the reason for not doing it at once is right: a trial's calls reserve nothing.
- **2:** fixed. Each 503 is asked again, and the check then expects exactly one 200 and 19 times 409. I read it but didn't run it.

## Summary for the human

The customer's audit log now shows who changed the AI caller, the call settings and the GoHighLevel connection, and who deleted a contact. Scripts and phone numbers stay out of it, and a change by our support is marked. One gap should be closed: a change to the call settings can still slip through without an entry in two cases. The two points from the last review are fixed.

## After the review (main session)

- **1:** fixed: the address is compared in small letters, and the row is written when the route answers, also if the caller has hung up. Both tested.
- **2:** filed in CAL-308.
- **3:** fixed: the row has no names any more, only which fields changed.
- The GoHighLevel rows have tests now.

Not rechecked by the reviewer.
