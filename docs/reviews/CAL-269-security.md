# CAL-269 security review: only admins undo opt-outs or go live

**Verdict: PASS WITH NOTES.** It can be merged. Nothing here blocks it.

Branch `cal-269-admin-only`, commit 3a8a252, reviewed 2026-12-28 against `origin/main`. Checked by reading the code and running the seven test files concerned: all pass.
The three services typecheck. The frontend has no packages installed in this worktree, so its typecheck, lint and pages were **not** run, only read; CI must be green.
No server, database or `.env` file was used.

## 1. Are the four routes closed?

**Yes.** `requireRole("ADMIN")` runs before the handler, and the role is compared with the user's row on every request (`shared/src/auth/index.ts`), so an old session doesn't keep admin rights.

| Route | Where |
|---|---|
| `DELETE /api/compliance/dnc/:id` | `services/calling-service/src/routes/compliance.ts:67` |
| `DELETE /api/compliance/suppressions/:id` | `services/calling-service/src/routes/compliance.ts:235` |
| `DELETE /api/blacklist/:id` | `services/lead-service/src/routes/blacklist.ts:103` |
| `POST /api/onboarding/sandbox` | `services/campaign-service/src/routes/onboarding.ts:92` |

**Other ways to undo an opt-out or go live: none found.**

| Way | Result |
|---|---|
| Sandbox mode | Written only by that route. Every call, demo and outreach calls included, reads it in `services/calling-service/src/services/vapi.ts:226` |
| Lead's do-not-call mark | No route clears it. The check covers all four lists for the whole organisation, also deleted leads (`services/calling-service/src/compliance/optOut.ts`) |
| Imports, new leads, demo calls | A new lead with the same number is still refused |
| Do-not-call import and adding | Only add or relabel entries |
| Contacts, GoHighLevel, campaign settings | Touch neither the lists nor the mark |
| API keys, Zapier | Keys only read, and only admins make them. The Zapier routes only manage webhooks |
| Email lists | Removing and adding a member again doesn't help: the suppression list is checked when adding and when sending |
| Platform list | Only through platform-service, with the platform login |

## 2. Admins and operators

Both get through. An operator signed in as a customer gets the session of one of its admins (`services/platform-service/src/routes/impersonate.ts`). Only an organisation without any admin gives a lesser role, and a role change always keeps one.

## 3. Pages

A non-admin sees "Only an admin can remove it" on the blacklist and "An admin can switch to live mode." on the dashboard, without the buttons. The do-not-call and suppression lists have no customer page.
Nothing in the frontend uses `BeforeAfter`, `Testimonials` or `NEXT_PUBLIC_SHOW_TESTIMONIALS` any more.

## 4. Tests

The changed tests check the same as before. They now use the real `requireRole`, and their user is an admin (`OWNER`, used before in one, isn't a role that exists). The three new files check that an admin can, that Member and Viewer get 403, and that nothing changed.

## 5. Secrets and private data

None. The number and address in the tests are invented. No off-limits file is changed.

## Findings

### 1. Medium, not from this branch: going live and removing a blacklist entry leave no record
`services/campaign-service/src/routes/onboarding.ts:92`, `services/lead-service/src/routes/blacklist.ts:103`

The other two routes write an audit row; these two don't. If someone who opted out is called again, nobody can say which admin removed the number or started real calls.
*Fix:* write an audit row in both, without the phone number.

### 2. Low, not from this branch: an operator's change looks like the customer's
`services/calling-service/src/lib/audit.ts:32`

The audit row names the customer's admin, also when an operator was signed in as them. Only the time of the operator's sign-in hints at it.
*Fix:* add `impersonatedBy` to the row when the session has it.

### 3. Low, not from this branch: a Member or Viewer can hide that a lead opted out
`services/lead-service/src/routes/leads.ts:63`

Scheduling a follow-up replaces the status `DO_NOT_CALL`, so the lead shows up as waiting for a call. The mark itself stays and the call is refused, so nobody is called.
*Fix:* refuse with 409 when the lead is marked do-not-call.

### 4. Low: the public docs don't say that this is for admins
`docs/public/sandbox-mode.mdx:22-30`, `services/api-gateway/src/openapi.ts:155`

Neither mentions admins or the 403. The page also names a switch under Settings → Account that doesn't exist.
*Fix:* one sentence in each, and remove the line about Settings.

### 5. Cosmetic: the homepage's section numbers skip
`frontend/src/components/marketing/Compliance.tsx:27`, `frontend/src/components/marketing/FAQ.tsx:37`

They now read 01, 02, 03, 05, 07. *Fix:* 04 and 05.

## Summary for the human

Members and viewers can no longer take anyone off the three lists or start real calls, and I found no other way for them to do it. Admins, and operators signed in as a customer, still can.
The most useful next step is finding 1: record who goes live and who removes a blacklist entry. It is older than this branch and can follow in its own backlog item. Findings 4 and 5 are quick to fix here.

## After the review (main session)

Not rechecked by the reviewer.

- **Findings 4 and 5:** fixed in this branch.
- **Findings 1 and 2:** CAL-274. **Finding 3:** CAL-275.
