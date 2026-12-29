# CAL-276 security review: who made a change, in the customer's audit log

**Verdict: PASS WITH NOTES.** It can be merged. Nothing in the new code is worse than low. Finding 1 is older, medium, and needs its own backlog row.

Branch `cal-276-operator-in-audit`, commit 02bbe4e, reviewed 2026-12-29 against `origin/main` (c30747a).
Checked by reading the code, and by breaking it on purpose in a temporary copy and running the tests there. The real-Postgres checks were not rerun. No `.env` file was used.

## What was checked

| Question | Result |
|---|---|
| Can a customer fake or hide the mark? | No. It comes only from the signed login token. The customer's own input is saved under `metadata.diff`, or in fixed fields, so it can't set or replace `byOperator`, which is added last |
| Can a customer learn which operator it was? | No way found. The customer's route selects its columns, without `target`, and can't filter by it (`services/auth-service/src/routes/auditLog.ts:55`). The data export has no audit rows. The other code that reads the audit log for customers uses only the action (`pauseReason.ts`, `stopReason.ts`). Failed writes log no row contents. The operator's sign-in row isn't shown to customers |
| Can we see it? | Yes, the admin audit page shows `target` |
| Are the rows otherwise the same? | Yes: actor, organisation, action, entity and details. Rows without details now leave `metadata` out, which the database saves as null. `target` changes only for an operator; on a role change the member's id is still in `entityId`, and nothing reads the old `target` |
| SYSTEM rows in notification-service | The helper would now save `{}` instead of null if there are no details. This can't happen today: every route that uses it requires a login |
| Still saved together? | Yes: sandbox mode, blacklist, do-not-call, suppressions, role change and domain deletion. Rows that were "best effort" before still are |
| 404 for the second delete | Correct. In that transaction only the delete can give `P2025`, and the failed request leaves no row |
| Undo for a list in the fake database | Weakens no test. Success returns the same values, failure still throws, and only the list's own writes are undone. With `$transaction` replaced by `Promise.all`, the new tests fail in lead-, calling- and campaign-service, as they should. Raw SQL in a list isn't undone, as in callbacks |
| Tenant scoping, secrets, off-limits files | Unchanged, none, none |

## Findings

### 1. Medium, not from this branch: an operator can charge the customer's card, and the record names the customer
`services/billing-service/src/routes/billing.ts:496`, `services/billing-service/src/lib/credits.ts:105`

Changing the plan is refused for operators (`billing.ts:194`), but a top-up is not. It charges the saved card, and its audit row names the customer's admin, without a mark. Replacing the saved card (`billing.ts:445`) is open too and writes no row. In a dispute, we would say that the customer agreed to the charge.
The plan's reason for leaving billing out, "operators can't change a plan", doesn't cover this, and CAL-265 names only the checkout.
*Fix:* refuse operators for top-ups and card changes, as for the plan, before top-ups are offered. Add it to CAL-265.

### 2. Low: in three services no test notices if the mark is lost
`services/auth-service/src/lib/audit.ts:22`, `services/crm-service/src/lib/audit.ts:23`, `services/notification-service/src/lib/audit.ts:19`, `services/notification-service/src/routes/coldEmailDomains.ts:192`

In the copy, I passed the helper only the user's id and organisation, as a later clean-up might. The mark was gone, but the typecheck and all tests of the three services and the guard still passed. The type of `customerAudit` doesn't mention `impersonatedBy`, so the compiler can't help.
The test file says "every service's audit helper marks an operator"; it proves this only for the shared function.
*Fix:* one test with an operator for each of the four places. Also add `impersonatedBy?: string` to the user types and to `customerAudit`.

### 3. Low: the guard misses some files and spellings
`tests/customer-audit.test.ts:27`, `tests/customer-audit.test.ts:28`

- The file pattern skips files directly in `src/`, such as `app.ts`. It finds none of them.
- Only `actorType: "TENANT_USER"` in double quotes is found. Single quotes pass, and so does `"TENANT"`, which billing-service uses.
- The four allowed files are not looked at further, so a new unmarked row there passes.

I tried the first two: the guard stayed green.
*Fix:* `git ls-files services` filtered on `/src/` and `.ts`; accept both quotes and `TENANT`, with billing's files listed and a reason; compare the number of matches per file.

### 4. Low, not from this branch: many changes leave no row, but the page says "every mutation"
`frontend/src/app/(dashboard)/settings/audit-log/page.tsx:60`

For example, these write no row, for customers and operators alike: the AI caller's settings (`services/campaign-service/src/routes/settings.ts:39`, `:125`), prompts (`services/calling-service/src/routes/callConfig.ts:358`), deleting a contact (`services/crm-service/src/routes/contacts.ts:80`) and the GoHighLevel connection (`services/crm-service/src/routes/ghl.ts:45`). A note written by an operator shows the customer's user as its author (`services/crm-service/src/routes/notes.ts:40`).
Starting a campaign leaves only a SYSTEM row that names nobody (`services/campaign-service/src/lib/stopReason.ts:30`).
A customer who finds no marked row could wrongly conclude that no operator changed anything.
*Fix:* now, let the page say "Important changes to your organisation's data". Later, add rows at least for the AI caller's settings, prompts, starting calls and deletions.

### 5. Low: the backlog says "in every service"
`docs/backlog.md:303`

Billing-service is left out, as the plan says.
*Fix:* "in every service except billing".

### 6. Low, not from this branch: two do-not-call or suppression deletes at once still give a 500
`services/calling-service/src/routes/compliance.ts:80`, `services/calling-service/src/routes/compliance.ts:259`

It is the same race that this branch fixes for the blacklist. Nothing wrong is saved.
*Fix:* the same 404 for `P2025`.

## Summary for the human

When one of our operators changes something while signed in as a customer, the customer's audit log now says so wherever such a change is recorded, except in billing. We can see which operator it was, and the customer can't. I found no way for a customer to fake or hide the mark.
Nothing blocks the merge. The most important follow-up is older than this branch: an operator can still top up credit with the customer's card, and the record says that the customer did it. Close that before top-ups are offered. Findings 2 and 3 would keep the new mark from getting lost unnoticed.

## After the review (main session)

Not rechecked by the reviewer.

- **1, fixed:** an operator signed in as the customer can't open a checkout or the payment portal, save a card or top up. This also closes that part of CAL-265.
- **2, fixed:** a test for each of the four helpers and for the verify button.
- **3, fixed:** the guard looks at every file, with any quotes, and at billing's rows. New rows in a file it already lists are still not noticed.
- **4:** the page's text is corrected. The missing rows are CAL-278.
- **5, fixed. 6, fixed:** both answer 404.
- A SYSTEM row without details has no `metadata` again.
