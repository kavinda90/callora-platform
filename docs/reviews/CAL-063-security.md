# CAL-063 security review: list pages (with CAL-135 and CAL-020)

PR #126, commit 6147302 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** FAIL (BLOCK), because of finding 1 only. CAL-135 is recorded as done, but another route still lets every role change the same fields. The list pages (CAL-063) and CAL-020 are fine.

*Run* means the tests, or the tests in a temporary copy with single lines changed. *Read* means by reading only. No database was used, so the plan's Postgres checks were not repeated.

## Findings

### 1. Medium, older than the branch, but the branch says it is closed: the role rule is missing on a second route
`services/campaign-service/src/routes/settings.ts:38`: `PATCH /api/settings/ai-caller` writes the caller's name, company, phone and prompt and has no `requireRole("ADMIN")`. Only `PATCH /api/settings` (`:124`) has it. The settings page uses the unguarded route (`frontend/src/app/actions/ai-caller.ts:20`). Blocked accounts are refused there; roles are not (*read*).

So these statements are wrong: `docs/plans/CAL-063-list-pages.md:19` ("already needed an admin"), the comment at `services/auth-service/src/routes/me.ts:199-200`, and the CAL-135 row at `docs/backlog.md:275`.

*Scenario:* a member or viewer changes what the assistant says on the organisation's calls. It stays within their own organisation.
*Fix:* `requireRole("ADMIN")` on that route, with a test for each role.

### 2. Low, new: most lists have no test of their scope
`shared/src/page.ts:45` accepts an empty scope, which the two operator lists need. In the copy, the scope of each of the 14 customer lists was emptied in turn. Only `/suppressions` failed a test; the other 13 passed their service's tests (*run*). The root tests were run for most of them too, but some root files can't load in the copy.

*Scenario:* a later edit empties or mistypes a scope, and a list shows all customers' rows with every test green. Today all 14 are right.
*Fix:* a test for each list with rows of two customers, or make `readPage` refuse `{}` unless the caller says explicitly that it means everyone.

### 3. Low, new: three properties of `readPage` that `tests/list-pages.test.ts` doesn't hold
Each was undone, and that file still passed (*run*):
- the scope on the cursor lookup (`shared/src/page.ts:52`). The other customer's row (`tests/list-pages.test.ts:31`) is the oldest, so its page is empty either way. `suppressionList.test.ts` in calling-service does catch this one;
- `deletedAt: undefined` (`shared/src/page.ts:52`), which lets a list go on after a deleted row;
- `scope` after `filter` (`shared/src/page.ts:59`), which stops a filter from replacing the scope.

*Fix:* give the other customer a newer row, and add a test for each of the other two.

## Answers
- **Scope.** All 16 lists keep theirs. Four use a parent row that was first looked up with the caller's organisation; the two operator lists are behind the platform login (*read*).
- **Filter.** It can't widen or replace the scope: the scope is spread last, the cursor condition is added under `AND`, and no filter takes a key from the request (*read*).
- **Query values.** `cursor` is a string or ignored; `limit` ends up from 1 to 200 (500 for the operators' email list). `status` in three email lists is still not checked, as before. An object there can only choose among the caller's own rows; an unknown value is an error (*read*).
- **Cursor.** Another customer's id and an unknown id get the same empty page (*run*). A deleted row of one's own only marks a position and isn't shown (*read*).
- **Soft delete.** The marker is only on the cursor lookup. The list query doesn't name `deletedAt` for contacts, leads and deals, so the shared client still filters them. Prisma 5.22 drops the undefined key for models without that column (*read*).
- **Dates and shapes.** The audit log's date range and the cursor condition are combined, not replaced. All date columns used are required, so none is null. Every `select` has `id`. The answers keep their shape for the frontend (*read*).
- **CAL-135, onboarding.** Sign-up creates an admin in a trial account, and that saves the profile (*run*). An account paused for lack of credit can also save (*read*).
- **CAL-020.** True: links are stored hashed, expire after an hour, work once and cancel the user's others, all in one transaction that locks the user first. The tests cover two resets at once (*run*).

## Checks
Passed (*run*): `list-pages` (24), `tenant-auth-guard` (240), `businessProfile` (7), `passwordReset` (17), `suppressionList` (40), `publicV1Auth` (15). Restoring the old guard on the business profile, removing the id tiebreaker, removing the scope from the list query and removing the check for an incomplete scope each fail a test. No off-limits file, migration, dependency or secret is in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
The new paging is safe: every list shows only the caller's own rows, and a cursor tells nothing about others. Password reset is indeed already hardened. Don't merge yet: the assistant's name and prompt can still be changed by any team member through the settings page's own route, while the backlog would say only admins can. That needs one line and a test. The other two points are missing tests, not faults.

## After the review (main session)
1. `PATCH /api/settings/ai-caller` and the prompt variants (create, change, delete) need an admin, with a test for each role. The settings page shows members the values without letting them save. The plan and the backlog row are corrected.
2. `readPage` refuses an empty scope; the two operator lists say `"everyone"`. A test lists the scope of all 16 calls and fails when one changes.
3. The tests now fail when any of the three is undone.
Other call settings open to every member: CAL-243.
