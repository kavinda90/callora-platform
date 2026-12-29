# CAL-259 security review, part 2 of 3: change roles and remove people

**Verdict: PASS WITH NOTES.** It can be merged. One finding is medium: some connections of a removed person keep working, and the page doesn't say so. Correct the text before the page reaches customers. The others are low.

Branch `cal-259b-remove-member`, commit db83a21, reviewed 2026-12-29 against `cal-259-team-invitations` (7342964), with the plan, D-032 and the review of part 1.
I read the code and its tests. I didn't rerun the suites or the checks on a real PostgreSQL. For finding 4 I tried only the order of the locks, in an empty throwaway PostgreSQL 17 with stand-in tables. No `.env` file was used.

## What was checked

| Question | Result |
|---|---|
| Customer separation | Good. Every read and write of the removal is limited to the organisation of the session. The two that go by the person's id alone come after that person was found in this organisation, under the lock. Another customer's person gives the same 404 as an unknown one |
| Unchanged assignee | Good. Only a deal or task of the own organisation counts, and only if it already names that person. Nobody new can be attached, and nothing is shown that the list doesn't already show. See finding 2 for the timing |
| Sign-in after removal | Ended at once: session, password, reset and verification links, two-factor, single sign-on. The session check also refuses the mark by itself. A reset link stored during the removal doesn't work |
| Keys, Zapier, invitations | API keys and invitations go, and an admin's Zapier token too. A key made in the same moment is refused, because its creator is no longer an admin. A new Zapier token needs the same lock |
| Emails | Callora's own emails look up the person or the admins when they are sent, so a removed person gets none. An old unsubscribe link only switches off their own emails, which is harmless |
| Calendars, call transfers, Stripe, webhooks | They go on. Finding 1 |
| Always one admin | Good. The caller must still be an admin under the lock and can't remove themselves, so the caller remains. Role changes and removals share the lock |
| Organisation deletion | Takes the same lock first, so the two can't block each other. If the removal comes second, the erased name stays erased. The placeholder address isn't mistaken for an erased one |
| Password reset and sign-up | No deadlock: a reset locks the person and then their links, the same order as here. Sign-up works on a new organisation |
| Role change | Same checks, order, answers and audit row as before. New are only the withdrawn invitations and their number in the audit row |
| Overdue, suspended, cancelled or being deleted | Refused with 402 before any work, as for every other change |
| Operator signed in as the customer | Allowed, as for the role change. Finding 3 |
| Audit rows and answers | Ids, roles and numbers only. The answer to a removal has only the numbers. No address, name or secret |
| The page | Others see no controls, and the service checks again. Errors are shown, also when the connection fails. An id from the browser can't lead outside the API |

## Findings

### 1. Medium: calendars, call transfers and Stripe emails of a removed person go on, and the page doesn't say so
`frontend/src/components/team-manager.tsx:22`, `frontend/src/components/team-manager.tsx:37`, `services/calling-service/src/services/calendarSync.ts:321`, `services/calling-service/src/services/callTools.ts:551`, `services/billing-service/src/services/stripe.ts:188`

The dialog says that the person loses access at once. It names webhooks as the only exception, and only for admins. But:
- A calendar connected with their own account stays connected. Meetings that the AI books, with the customer's details, still arrive there.
- A phone number they gave for call transfers still gets live calls.
- If they started the first payment, Stripe has their address as the customer's. Receipts and payment reminders that Stripe sends still go there.

Any member can connect a calendar or add a number (CAL-243), so this isn't only about admins. The database doesn't record who added them, so the removal can't switch them off by itself.
*Fix now:* name calendars, transfer numbers and the billing address in the dialog, for every removed person. *Later:* extend CAL-254, which covers webhooks, to record who added a calendar or number, and offer to disconnect it.

### 2. Low: work can return to a removed person in the same moment
`services/crm-service/src/routes/deals.ts:95`, `services/crm-service/src/routes/tasks.ts:87`

The unchanged assignee is checked first and then written again. If the removal moves the deal or task between the two, the old person is written back. The open work then belongs to someone who is gone. A new assignment that was checked just before the removal has the same result. It gives no access.
*Fix:* don't write the field when it is unchanged, as the plan says: `assignedToId: unchanged ? undefined : assignedToId`. The rare new assignment can stay as it is.

### 3. Low: an operator can remove people, and the record names the customer's admin
`services/campaign-service/src/routes/settings.ts:187`, `services/campaign-service/src/services/team.ts:151`

An operator signed in as the customer acts as the oldest admin. The audit row shows that admin as the one who removed the person, and the open work moves to them. Only the separate sign-in row points to an operator.
The role change does the same today. But a removal can't be undone, and it also revokes API keys, which operators may not do directly (CAL-267). Organisation deletion is refused for them too.
*Fix:* refuse the removal with `IMPERSONATION_NOT_ALLOWED`. If support needs it, allow it and add `byOperator: true` to the row, as for sandbox mode. For the role change, CAL-276 covers the row.

### 4. Low: a removal and a new API key by the same person can stop each other
`services/campaign-service/src/services/team.ts:118`, `services/campaign-service/src/services/team.ts:63`

Changing the address and clearing the Zapier token both need the strongest lock on their row, because both columns are unique. The role change needed it only for the token. If the person creates an API key in that same moment, each side can wait for the other. PostgreSQL then stops one of them; I saw this with the same order of locks.
Nothing is half done. If the removal is the one that is stopped, the page says that the person may still have access and asks to try again, which is right.
*Fix:* none needed now. Trying once more after a deadlock would hide it.

### 5. Low: finished work can show the placeholder address, and the backlog says no page shows it
`frontend/src/app/(dashboard)/pipeline/[id]/page.tsx:76`, `frontend/src/app/(dashboard)/tasks/page.tsx:113`, `frontend/src/components/activity-timeline.tsx:124`, `docs/backlog.md:90`

These places show the name, or the address if there is no name. For a removed person without a name that is a made-up `removed+…` address. The review of part 1 asked for "Removed member" here. Sign-up requires a name, so only older accounts can be affected.
CAL-277 and the plan say that no page shows the assignee. Two do; none changes it.
*Fix:* show "Removed member" in that case, and correct the sentence in CAL-277 and the plan.

### 6. Low: some of what the removal clears has no test
`tests/integration/campaign-isolation.check.mjs:234`

The check looks at mark, name, role, verification, password and address. The test person has no verification link, two-factor or single sign-on data, so losing one of those lines would go unnoticed. Withdrawing invitations on a role change is tested only with a stand-in that returns 0; the real check covers the removal, which uses the same function.
*Fix:* give the test person those fields and expect them empty. Add one invitation to the existing role check.

## Do the tests prove what they claim?

- **Access ends:** yes. The old session works before and gets 401 after. Keys, reset links, Zapier token and invitations are checked on a real database, with rows that must stay. The gap is finding 6.
- **Open work moves, B's stays:** yes. B has rows naming the same person, so a missing filter would show. Finished work, the name on the note and reuse of the address are checked too.
- **Two admins at once:** yes, for the result. Ten rounds, half with a role change, and exactly one request succeeds each time. It doesn't prove that both reached the lock together every time.
- **Yourself, and a member:** yes, 400 and 403, and nobody is gone.
- **Unchanged assignee:** yes, on both routes. The tests of part 1 still refuse a removed person or another customer's as a new assignee.
- **Role change:** yes. The old cases are the same; only the stand-in and the number of invitations were added.
- **Operators and overdue organisations:** no test for the new route. The code is the same as for the other routes.

## Summary for the human

Removing someone ends their sign-in, keys and links at once, always leaves an admin, and doesn't touch other customers. Nothing blocks the merge. Before customers see the page, the dialog should also name calendars, transfer numbers and the billing address, because these go on after the removal. It is also worth deciding whether our own operators may remove a customer's people; I recommend not. The other points are small.

## After the review (main session)

Not rechecked by the reviewer.

| # | Outcome |
|---|---|
| 1 | The dialog names webhooks, calendars, transfer numbers and Stripe's emails, for everyone who is removed. The rest is added to CAL-254. |
| 2 | Fixed as proposed. |
| 3 | Refused for operators, like plan changes and API keys. Kavinda is told and can decide otherwise. |
| 4 | No change needed. |
| 5 | Fixed: "Removed member" on the deal page, the task list and the timeline; CAL-277 and the plan corrected. |
| 6 | Both cases added to the real-database check. |
