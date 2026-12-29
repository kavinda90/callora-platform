# CAL-268 security review: a contact's history, and addresses that exist

**Verdict: PASS WITH NOTES.** It can be merged. No finding is worse than low, and no customer can see another customer's data through the new route.

Branch `cal-268-contact-history`, commit 7f7424e, reviewed 2026-12-29 against `origin/main`.
Checked by reading the code, breaking the route and the address test on purpose in a temporary copy, and timing hand-written versions of the queries on an empty Postgres filled with made-up rows. The full suites and the isolation checks on Postgres were not rerun. The frontend was only read. No `.env` file was used.

## 1. The history route

| Question | Result |
|---|---|
| Another customer's data | Not reachable. The contact, leads, notes, tasks, deals and emails are each limited to the organisation of the signed-in user. Calls have no organisation of their own and are limited through their lead. A wrong link between organisations, or the same phone number at another customer, shows nothing |
| Email subjects | The campaign behind an email isn't checked again, but the worker writes both with the same organisation (`services/notification-service/src/workers/emailCampaignWorker.ts:486`) |
| Fields | Fixed lists. No costs, transcripts, vendor ids or error texts. One exception in the summary: finding 1 |
| Deleted rows | Deleted calls, notes, tasks and deals are left out |
| Load | Five queries with at most 51 rows each, behind the login and the gateway's limit |
| Speed without a new index | Fine for now: finding 2 |

## 2. Leads with the same phone number

Not harmful. Everything shown belongs to the same customer. An empty number matches nothing. Two businesses that share a number, such as a reception desk, share their history: finding 3.

## 3. Admin pages

| | Revenue metrics | Quota credit |
|---|---|---|
| Platform login | Yes, checked against the database on each request | Yes |
| Audit row | Only reads | Yes, saved together with the change |
| Validation | No input | Kind, whole units from 1 to 1,000,000, and a reason. An unknown organisation gives 404 |
| Does the page fit? | Yes, every field that it reads is sent | Yes, both what it sends and what it reads |

A credit lowers the month's count and never goes below 0. It changes neither the spend cap nor what is reported to Stripe. Any platform user may give one, not only a super-admin; that is older than this branch.

## 4. What was removed

No removed address has a route in any service, so nothing that worked is lost.

| Need | Still there? |
|---|---|
| Paying an overdue invoice | Yes. An overdue organisation sees its unpaid invoices with a "Pay" link to Stripe instead of the dashboard (`frontend/src/app/(dashboard)/blocked-screen.tsx`). The "Payment issues" page opens Stripe's portal |
| Opting out | Untouched: unsubscribe links, blacklist and do-not-call lists |
| Deleting data | Untouched: the data page for the whole organisation. Bulk delete never worked |
| Auto-recharge | Nothing charges automatically, so there is nothing to turn off. The database has it on by default: CAL-273 must turn that around before anything charges |

Removing the form for a customer's own vendor keys is an improvement (CLAUDE.md, section 4, rule 2). Texts that are no longer true: finding 5.

## 5. The address test

It reads 270 calls. Apart from the two sign-in addresses in CAL-279, each has a route. I also checked what the test doesn't: each route is in the service to which the gateway forwards, and none matches only because a fixed word stands where a route expects an id. So the claim is true today for API calls. New mistakes can slip through: finding 4.

## 6. Do the tests notice a missing filter?

| Removed from the route | Unit test |
|---|---|
| Organisation filter of the contact, leads, notes and tasks together, notes alone, tasks alone, deals, emails | Fails each time, as it should |
| Check for an empty phone number; deleted calls | Fails, as it should |
| Cost and transcript added to the answer | Fails, as it should |
| Deleted notes and tasks; deleted deals | **Still passes**: finding 6 |

The new cases for Postgres put another customer's call, note, task, deal and email on the contact or its number, which is the right setup. I only read them.

## Findings

### 1. Low: some calls show an internal text as their summary
`services/crm-service/src/routes/contacts.ts:76`, `services/calling-service/src/routes/internal.ts:474`

For a call from an outreach sequence, the summary first holds an internal mark with the recipient's id and the first 500 characters of the call's instructions. It is replaced only when the call gets a real summary. A call that is running, or that nobody answered, keeps it, and the history shows it as what happened. The text is the customer's own, so nothing leaks, but it is confusing.
*Fix:* leave the summary out when it starts with `__outreach_recipient__:`. The page then shows the status and length. Add a test.

### 2. Low: notes and tasks read whole tables
`services/crm-service/src/routes/contacts.ts:80`, `services/crm-service/src/routes/contacts.ts:81`

With 500,000 leads and 300,000 notes of all customers, the query for notes took about 0.16 seconds and read both tables completely. The one for tasks has the same form. Calls and emails took about 0.01 seconds. This grows with all customers' data, not with one customer's.
*Fix:* later, in a migration: indexes on `Lead(organizationId, phone)` and `Lead(contactId)`. Then read the lead ids first and ask for notes and tasks by those ids. Nothing is needed before launch.

### 3. Low: the history doesn't say which business a call was with
`services/crm-service/src/routes/contacts.ts:70`

When two businesses share a number, the summary of a call with one appears on the other's page without a name. Someone could act on it for the wrong business.
*Fix:* also return the lead's business name for calls, and show it when it differs from the contact's.

### 4. Low: some dead addresses pass the test
`tests/website-addresses.test.ts:59`, `:87`, `:95`, `:104`, `:118`, `:149`

The plan says that an address the test can't read fails it. In the copy, these passed:

- the second path of an `a ? b : c`
- a fixed word where a route has an id, such as `/contacts/some-word`. Some of the removed bulk addresses had this form, but with a method that has no such route
- a value directly after a word, with more path behind it: the rest is ignored
- a method given through a variable or `...options`: it counts as GET
- `globalThis.fetch`, or an imported function under another name
- a file directly in `frontend/src/`

A dead path, a wrong method, a path from a parameter and the old "Quota credit" address were all noticed.
*Fix:* read both paths of a condition; report options that aren't written out, and a value after a word unless it ends the path; compare a fixed word only with fixed words; list files with `git ls-files frontend/src`. Otherwise, name the limits at the top of the test.

### 5. Low: texts that are no longer true
- `frontend/src/app/(dashboard)/pipeline/page.tsx:72`: the heading "All deals (bulk)", and the comment above it. *Fix:* "All deals".
- `frontend/src/app/(dashboard)/billing/page.tsx:16`: the comment still names auto-recharge.
- `frontend/src/app/(dashboard)/contacts/page.tsx:97`: "Qualified leads automatically become contacts" was never true. It is in CAL-279, but the sentence can be corrected now.

### 6. Low: no test notices if deleted notes, tasks or deals appear
`services/crm-service/src/__tests__/contactHistory.test.ts:61`

Only a deleted call is tested.
*Fix:* add a deleted note, task and deal to the second test.

### 7. Low, not from this branch: the admin page for spend caps leads nowhere
`frontend/src/app/admin/spend-caps/page.tsx:42`, `frontend/src/app/admin/spend-caps/page.tsx:59`

"Load" and "Clear" go to `/spend-caps`, but the page is `/admin/spend-caps`. An operator who wants to see or change a customer's cap gets "not found". The new test reads only API calls, not forms and links. `frontend/src/app/admin/actions/index.ts:47` refreshes the same wrong address.
*Fix:* `/admin/spend-caps` in all three places.

### 8. Cosmetic, not from this branch: "Quota credit" accepts an empty reason
`frontend/src/app/admin/tenants/[id]/AdminTools.tsx:107`

The route refuses it, and the page shows the raw answer.
*Fix:* `required` on the reason, and `max={1000000}` on the units.

## Secrets and private data

None. The numbers and addresses in the tests are invented. No off-limits file is changed. A built file that the first commit added by mistake is removed by the second.

## Summary for the human

The contact page now shows its history, and I found no way to see another customer's data in it: every filter is there, and the test fails when any of them is removed. The two admin pages now reach routes that check the login, and a credit is recorded. Nothing that worked was removed, and overdue customers can still pay. Findings 1, 5, 6 and 7 are quick to fix here. The others can follow later.

## After the review (main session)

Not rechecked by the reviewer.

- **1, fixed** for the history. Other places that show a call's summary: CAL-280.
- **2:** CAL-280, with the next migration.
- **3:** left as it is.
- **4, partly fixed:** the test reads every file under `frontend/src`, and fails on options that it can't read. The rest is in CAL-280.
- **5, 6, 7 and 8, fixed.**
