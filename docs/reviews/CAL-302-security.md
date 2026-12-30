# CAL-302 security review: the Tasks page says who must not be called

**Verdict: PASS WITH NOTES.** The change reveals no other customer's data. But the warning is missing in cases where the code says it appears. Fix findings 1 and 2 before merging: they are small, and people will trust this warning.

Branch `cal-302-task-do-not-call`, commit d194332, reviewed 2026-12-29 against `origin/main` (747c7cd).
Run: all tests of crm-service (374, and 5 skipped), campaign-service (645), lead-service (294) and the root tests (1,782), all pass; type checks of the three services, clean. Two short trials without a database for findings 1 and 2.
Not run: the frontend's type check (its packages aren't installed here), and anything against a real database.

## What was checked

| Question | Result |
|---|---|
| Tenant isolation | Tasks, marked leads and the Blacklist page are read for the caller's own customer only, taken from the login |
| Old wrong links | A lead of another customer is skipped: neither its mark nor its number is used |
| Lead's data in the answer | Taken out before the answer. Only yes or no is added |
| What it says about the shared list | Yes or no, without the list or the source. A customer can learn that a number is on some list, which a refused call tells them too. To find out they need a lead with that number |
| A list can't be read | The whole page shows an error. That is better than a page without warnings |
| The change to the test database | Right: it only adds the link from a task to its assignee, which the route has always loaded. See 1 for what that database doesn't imitate |
| Line breaks in the description | Shown as text, no HTML |

## Findings

### 1. Medium: the opt-out of a deleted lead isn't found
`services/crm-service/src/lib/taskOptOuts.ts:35`

The comment says that deleted leads count. They don't: the shared database client adds "not deleted" to every such search of leads by itself (`shared/src/prisma/index.ts:59`). I ran that code, and it adds the condition here. The check before a call uses its own SQL and does find them.
The test "also a deleted one" passes only because the test database doesn't imitate this.
*Scenario:* someone is in two lists. They opt out, and the customer deletes the marked lead. The task of the other lead shows no warning, and a team member calls.
*Fix:* include deleted leads explicitly, as the export does (`_includeDeleted`). Let the test check what is asked of the database, or have the test database imitate the filter.

### 2. Medium: a number written with brackets or dashes isn't recognised
`services/crm-service/src/lib/taskOptOuts.ts:26`

The search compares whole texts and knows only forms made of digits. "(415) 555-0100" and "415-555-0100" aren't among them; I tried it. Leads from the search are stored as Google writes them (`services/lead-service/src/routes/internal.ts:284`), so this is an ordinary case. The check before a call compares the digits.
*Scenario:* a lead found through the search opts out. The same business was also imported from a file and has an open task. No warning. Old Blacklist entries written this way are missed too.
Also missed, though more rarely: shared entries with an extension at the end. And a number that can't be read shows no warning, while a call to it would be refused.
*Fix:* use the same comparison as before a call. Best is to move those list checks to the shared package, so that there is one rule and not two.

### 3. Medium: other tasks and pages show no warning
`services/crm-service/src/routes/contacts.ts:43`, `services/crm-service/src/lib/taskOptOuts.ts:24`

A contact's page shows the same open tasks, without the warning. A task made there belongs to a contact and not to a lead, so it never gets one, on the Tasks page either.
*Scenario:* a team member adds "Call Ann on Monday" on the contact's page. Ann opts out on Friday. Nothing tells them.
*Fix:* also check the contact's number and its leads, and show the warning on the contact's page. This can be a follow-up before go-live.

### 4. Low: the page doesn't say that the uploaded list is left out
`services/crm-service/src/lib/taskOptOuts.ts:4`

Leaving it out is acceptable for now, but not silently. A customer who uploaded a do-not-call list will expect it to count here. The hashing isn't a real obstacle: calling-service checks the list by hashing the number the same way.
*Fix:* ask calling-service, which has the secret for the hash; don't copy that secret to another service. Until then, one line on the page: "Your uploaded do-not-call list isn't checked here."

### 5. Low: load with very many tasks
`services/crm-service/src/lib/taskOptOuts.ts:29`

The page has always loaded all tasks. Now each open task with its own number adds about 13 values to each of three searches. PostgreSQL takes at most 32,767 values in one query, so from roughly 2,500 such tasks on it depends on Prisma splitting the query. I couldn't try that. If it doesn't, the page fails for that customer. A lead's number has no index, but the marked leads do, so ordinary amounts are fine.
*Fix:* check in portions of 500 numbers, or load the page in parts.

## Do the tests prove what they say?

Mostly. They use the real route and show that another customer's mark, blacklist and lead give no warning, that expired entries and finished tasks don't either, and that neither the number nor the lead is in the answer.
Two don't: "also a deleted one" (finding 1), and "however it is written", which tries only the ten bare digits (finding 2). Not tested: a task with a contact only.

## Recheck of CAL-287 (merged, 747c7cd)

**PASS WITH NOTES.** Nothing needs to be undone.

| Finding | Now |
|---|---|
| 1. Demo becomes a qualified lead | Solved: demos are left out, with a test |
| 2. Email against a newer conversation | Solved: such a call isn't judged |
| 3. Old calls use up the new month | Mostly solved: the newest first, and late judging stops at 80 percent of the month's AI limit. I suggested half; the share is a product decision, so Kavinda should know the number. The daily spending limit has no such share, but late judging takes little of it |
| 4. Erased conversations | Solved |
| 5. Outages | Mostly solved: it stops after three failures in a row, so little is lost. The cent is still reserved before the AI's availability is checked |
| 6. Database load | Solved: grouped in the database, and the calls are read at once |

New, Low (`services/campaign-service/src/workers/missedCalls.ts:73` and `:98`): the 20 newest calls are picked first, and only then are those with a newer conversation skipped. Skipped calls stay on the list. If a customer has 20 of them, they fill every round and the older calls are never judged. *Fix:* mark a skipped call as done, or go on until 20 have been judged.

## Summary for the human

The Tasks page now warns when someone must not be called, and shows nothing of other customers. The warning is still missing if the marked lead was deleted, or if the number was stored with brackets or dashes, which is how Google's numbers arrive. Both should be fixed before merging, because a page that warns sometimes makes people trust it when it is silent. Before go-live, contacts' tasks should get the warning too, and the page should say that the uploaded list isn't checked. The late judging of calls is in good order; old calls may use up to 80 percent of a month's AI limit, so please confirm that number.

## After the review (main session)

- **1, 2:** fixed: deleted leads are read, and numbers are compared however they are written. The tests imitate the soft-delete filter and use numbers as Google writes them.
- **3:** a task with only a contact is checked by the contact's number. The contact's page shows only how many tasks there are.
- **4:** the page says that uploaded lists aren't checked there.
- **5:** fixed: at most 500 numbers per query.
- **CAL-287:** the new note about calls with a newer conversation goes into part 2 of CAL-287, with the share of 80%.

Not rechecked by the reviewer.
