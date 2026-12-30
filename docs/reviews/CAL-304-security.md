# CAL-304 security review: more do-not-call warnings on the Tasks page

**Verdict: PASS WITH NOTES.** No warning that was there before can be missing now, and no other customer's data gets in. The two notes are low: one gap in a rare case, and one sentence on the page that isn't always true.

Branch `cal-304-task-warnings`, commit 7586b99, reviewed 2026-12-30 against its parent 7f1d8da (CAL-291 and CAL-308).
Run: all tests of crm-service (408, 5 skipped), calling-service (1,812), campaign-service (656) and the root tests (1,785), all pass; type checks of the three services, clean (see the remark at the end).
Not run: the frontend's type check in this worktree, and anything with a real database.

## What was checked

| Question | Result |
|---|---|
| Tenant isolation | Good. Marked leads are read for the own organisation only. A linked lead or contact of another customer is left out before its number or its contact is used |
| Old wrong links (CAL-120) | A task that names another customer's lead or contact gets neither a warning nor the new flag. If an own lead names another customer's contact, that contact is only compared with own leads, so nothing about the other customer shows |
| Can a warning be missing that was there before? | No. The checks by lead, number, blacklist and shared list are the same, and the new one only adds warnings. A task without a readable number is now checked too, which it wasn't before |
| Leads without a contact | Aren't confused with each other. Tested |
| What the answer holds | Only one new yes/no. The linked lead and contact, with their number, are removed as before. The task's own `leadId` and `contactId` were already in it |
| Load | Hardly changed. The same single query reads all marked leads of the customer, now also those without a number, and the comparison uses sets. That query and the list of tasks have no upper limit, as before |

## Findings

### 1. Low: only one contact per task is looked at
`services/crm-service/src/lib/taskOptOuts.ts:48`

If a task names a contact and a lead, and the lead belongs to another contact, only the task's own contact counts.
*Scenario:* the lead's contact has refused calls through a third lead with another number. The task shows no warning. This needs links that don't match, and it was the same before.
*Fix:* keep both contacts for a task and warn if either has a marked lead.

### 2. Low: "do-not-call lists weren't checked" isn't always true
`services/crm-service/src/lib/taskOptOuts.ts:47`, `frontend/src/app/(dashboard)/tasks/page.tsx:111`

The flag is set as soon as one of the two numbers, the lead's or the contact's, can't be read. If the other one can be read, it was checked. The mistake is on the safe side.
*Fix:* "A phone number of theirs can't be read, so it wasn't checked against do-not-call lists."

The other text, "Don't call: they are marked do-not-call", is also right for the new case: the mark is on the same contact, only with another number.

## Do the tests prove what they say?

Yes. Another lead of the same contact is tested through the task's contact and through its lead, with and without a number. So are leads of another contact or of none, an unreadable number, no number, a finished task, and that the unreadable text isn't in the answer. Missing: a task whose two numbers differ in readability, and an own lead that names another customer's contact.

## Recheck of CAL-308 (9210813, PR 212)

- **1:** accepted by the main session. The comment now says that the vendor can read the state and that only IDs may be in it.
- **2:** mostly fixed. Stopping a stopped campaign and saving no setting leave no row. A draft or finished campaign still gets a "stop" row, because only `CANCELLED` is left out (`services/campaign-service/src/routes/campaigns.ts:502`). The status does change there, so this is a matter of wording. The rest is in the backlog.
- **3:** fixed. A new campaign and a successful lead search leave a row, without the name or the search words. Tested, and `stopReason.ts` isn't confused by the new names.

## Remark: Prisma calls are hardly type-checked

In one of my runs the type check of crm-service failed in `services/crm-service/src/services/orgDeletion.ts:432` and `services/crm-service/src/routes/ghl.ts:75`; minutes later it was clean. The errors come up when the generated Prisma client lies in `shared/dist`, as it does while integration checks are prepared. Without it, as in the image builds, its types are missing and mistakes in database calls aren't noticed. These two are about types only and change nothing at run time. It is older than this change, but worth a backlog item.

## Summary for the human

The Tasks page now also warns if someone refused calls under another of their numbers, and says when a phone number can't be read. No existing warning is lost and nothing of other customers is shown. One sentence on the page could be a little more exact.

## After the review (main session)

- **1:** fixed: both contacts of a task are looked at. Tested.
- **2:** fixed with the proposed text.
- The type checks are CAL-310.

Not rechecked by the reviewer.
