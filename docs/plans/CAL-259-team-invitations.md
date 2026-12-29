# CAL-259: Team invitations

needs-approval: no. The feature and its email are approved (D-029), and so are all recommendations of section 9 (D-032).
type: feature · owners: db-migration, backend-dev, frontend-dev, qa · migration: yes, additive

Everything with a file and line was read in this worktree. Nothing was run.

## 1. Acceptance criteria

1. An admin invites an address as Admin or Member. The person gets one email, opens the link, sets a name and password, and can sign in. Their address counts as verified.
2. An admin sees members and open invitations, and can resend or withdraw one, change a role and remove a member. Others only see the members.
3. A link works once, for 7 days, and stops after a resend, a withdrawal, or when the admin who sent it loses the role or is removed.
4. No answer to the admin shows whether an invited address has an account elsewhere. An existing account is never changed by an invitation.
5. An organisation never gets more people than its plan allows through an invitation, however many requests come at once. Open invitations hold a place.
6. Removing someone ends their session, API keys and invitations at once. If they were an admin, the Zapier token goes too (D-026). Notes and history keep their name; open work moves to the admin who removed them.
7. An organisation always keeps an admin, also when two admins act on each other at the same moment. Nobody removes themselves.
8. An overdue, suspended, cancelled, paused-trial or deleting organisation can neither invite nor take in anyone.
9. The price list promises several users only once this works.

Out of scope: custom roles, one person in several organisations, single sign-on, changing one's address, transferring notes.

## 2. What exists today

| Point | Finding |
|---|---|
| Role change | `campaign-service/src/routes/settings.ts:173-236` does it all under a lock on the organisation: checks the caller again, keeps one admin, ends sessions, revokes the person's API keys, clears the Zapier token, writes the audit row. **Reuse it.** Two admins at once are already tested (`campaign-isolation.check.mjs:176`) |
| Sessions | `checkTenantSession` (`shared/src/auth/index.ts:104`) compares version, organisation and role with the row on every request. Raising `tokenVersion` is enough |
| API keys | `lead-service/src/middleware/apiKeyAuth.ts:95` refuses a key whose creator isn't an admin, but accepts one whose creator **is gone**. Deleting the user row would weaken this |
| Seats | `assertSeatAvailable` (`shared/src/quota/index.ts:260`) counts users, without a lock, and has no caller. Sign-up uses the other variant |
| Plans | `platform-service/src/seed/plans.ts:15-17`: 1, 3 and 10 people. The seed never changes an existing plan |
| Deleting a user | `Note.authorId` is required and its foreign key is `RESTRICT` (`20260501100000_init/migration.sql:1056`), so the database refuses it for anyone who wrote a note |
| **Team page** | **There is none.** `components/team-manager.tsx` is used by no page, and calls the server-only `fetchWithAuth` from a client component. The checklist links to `/settings/team` (`onboarding.ts:71`), which doesn't exist |
| **Roles** | **Viewer can do everything Member can.** No service checks for it; the only checks are for Admin. Members can also remove do-not-call entries (`compliance.ts:66`), suppressions (`compliance.ts:234`) and blacklist entries (`blacklist.ts:103`), and switch practice mode off (`onboarding.ts:91`) |
| Sent emails | `emailBudget.ts` limits emails per mailbox, in memory. `POST /internal/send-email` meters and refuses closed organisations when given `organizationId` |

The roles matter now because until today every user was the admin of their own organisation.

## 3. Approach

**Where.** Members stay in campaign-service, next to the role change. Invitations go to auth-service, which owns accounts and tokens, under `/api/auth/invitations`.
That prefix is already routed by the gateway (`index.ts:291`) and by `edge`, so neither changes. Both services take the same row lock as today:
`SELECT id FROM "Organization" WHERE id = … FOR NO KEY UPDATE`.

**An invitation is a row that exists only while it is open.** Accepting or withdrawing deletes it; the audit log keeps the history. There are no states to
confuse, "used once" is a `deleteMany` that must count 1, and no address of someone who never joined stays behind.

**A removed person is marked, not deleted.** `User.deletedAt` is set and `"User"` joins `SOFT_DELETE_MODELS` (`shared/src/prisma/index.ts:9`). Then every
`findFirst`, `findMany` and `count` in every service leaves them out: seats, the last-admin check, the admin who gets email, the author of call notes
(`callTools.ts:611`), and signing in as a customer. Notes still find their author, because relations aren't filtered. The address is replaced, so it is free again.

### Invite, resend, withdraw (admin)

Middleware: `requireAuthNotBlocked` (`requireAuth.ts:75`), `orgRateLimit` 30 an hour. An operator signed in as the customer is refused, as for plan
changes (`billing.ts:190`): the email would go out in the customer's name.

`POST /` takes `{ email, role }`. `email`: at most 254 characters, through `normalizeEmail`. `role`: `ADMIN` or `MEMBER`. Nothing else is accepted, so there is no personal message. In one transaction:

1. Lock the organisation. Check again that the caller is an admin, and that it is neither blocked nor being deleted.
2. Someone here has the address → 409 `ALREADY_MEMBER`. An invitation exists and is open → 409 `ALREADY_INVITED`. An expired one is replaced.
3. Members + open invitations + 1 must fit the plan, else 402 `seat_limit_exceeded` with `current` and `limit`. No subscription: refused.
4. At most 20 invitation emails in 24 hours per organisation, resends included, counted from the audit rows of step 6. This survives restarts and withdrawals.
   At most 3 in 24 hours to one mailbox from all organisations together, with its own allowance in `emailBudget.ts`, so that it can't use up someone's password emails.
5. Store the row with the SHA-256 of 32 random bytes; expiry in 7 days. Set `obInvitedTeamAt` if empty.
6. Audit row `TEAM_INVITATION_SENT` (invitation id, role, resend yes/no; no address).

After the commit the email is sent and awaited (10 seconds at most), with `organizationId` and `required: true`. The answer is the invitation and `email: "sent" | "maybe_sent" | "not_sent"`.
If it wasn't sent, the invitation stays and the page offers "Resend". The raw token is never returned or logged.

**The service doesn't look up whether the address has an account elsewhere**, so neither the answer nor its timing can show it.

`POST /:id/resend` makes a new token, so the old link stops, and starts the 7 days again. Same checks, not counting itself. `DELETE /:id` withdraws. Both filter by `organizationId`; an unknown id is 404.
`GET /` returns the open and expired invitations, the number of members and the limit.

### Accept (no session)

`POST /preview` `{ token }` → address, organisation name, role. `POST /accept` `{ token, name, password }`. Both are POST, so opening the link does nothing by itself and tokens stay out of API logs.

1. Find the row by hash. Unknown, used, withdrawn, replaced and expired get the same 400 `INVALID_INVITATION`. Only then is the password hashed, so strangers can't make us do that work.
2. `name`: the `displayName` rule of `auth.ts:80`. Password: `isStrongPassword`.
3. In one transaction: lock the organisation; `deleteMany` by id, hash and unexpired must count 1; the organisation isn't blocked or being deleted; members + 1 fit the plan;
   nobody has the address (`findAccount` rules); create the user with the invitation's address, role and organisation and `emailVerified: true`; audit `TEAM_INVITATION_ACCEPTED`.
   Any refusal rolls back, so the invitation can still be used later.
4. The request can't choose address, role or organisation. No session is made; the page leads to sign-in. No welcome email (not approved, and it speaks of the trial).

| Refusal | What the page says |
|---|---|
| `INVALID_INVITATION` | "This invitation is no longer valid. Ask for a new one." |
| `EMAIL_HAS_ACCOUNT` (409; also for the unique-key error when two requests race) | "This address already has a Callora account, and an account belongs to one organisation. Ask to be invited with another address." Only someone who has the link, so the mailbox, sees this. The preview says it too |
| `INVITATION_ON_HOLD` (blocked, or no place left) | "This invitation can't be used right now. Ask the person who invited you." No reason: that is the customer's business |

### Change a role, remove a member (campaign-service)

Move the body of the role change to `services/team.ts`, with one helper `revokeAccess(tx, …)` used by both. New in it: when someone loses the admin role, their open invitations are deleted.

`DELETE /api/settings/team/:userId`, `requireRole("ADMIN")`, same lock and same check of the caller:

- Yourself → 400 "Ask another admin to remove you." So the caller always remains as an admin, and the last one can't disappear. Of two admins removing each other, the second is refused because they are no longer one.
- Update the row: `deletedAt`, role `VIEWER`, `tokenVersion` + 1, `emailVerified: false`, address `removed+<uuid>@callora.local`, random password, verification, two-factor and single sign-on fields emptied. **Keep the name.** Delete their password-reset links.
- **Not** `deleted+…`: `isErasedUser` (`orgDeletion.ts:240`) would take the row for already erased, and the name would survive the deletion of the organisation.
- `revokeAccess`: API keys, invitations and, for an admin, the Zapier token.
- Unfinished tasks, deals and leads assigned to them, and deals and contacts they own, go to the admin who removes them. Finished tasks, notes, deal history, campaigns and call scores stay as they are.
- Audit `TEAM_MEMBER_REMOVED` with the old role and counts, no name or address.

Webhooks they added keep sending until CAL-254 is done; the dialog says so, as it does today.

### Limits, downgrades, trials

- Accepting also takes the lock, so of several people taking the last place one gets in.
- After a downgrade below the number of people everyone stays, "5 of 3 places used" is shown, and nobody can be invited or accept until enough are removed. While an account is blocked, nobody can be removed either, as with every other change today; removed or not, nobody there can do anything but pay or delete the account.
- A trial has one place, so it can't invite. This also keeps the email out of reach of free sign-ups.
- A paused trial is `PAST_DUE` in the CAL-076 plan, which `requireAuthNotBlocked` already refuses. In the transaction use `isBlocked` from `shared/src/quota` (export it), not a list of statuses of our own.

### The email

`notification-service/src/emails/teamInvitation.ts`, `teamInvitation({ acceptUrl, inviterEmail })`. Fixed subject: "You're invited to a team on Callora". Text: "`inviterEmail` has invited you to
join their team on Callora", the button, "valid for 7 days", and "If you don't expect this, ignore this email: no account is created."

The only thing a customer influences is the inviter's own **verified address**, escaped. No organisation name, inviter's name or message: these are free text to an unproven address (CAL-145). The organisation's name appears on the page, as plain text, after the link is opened. No promotion, and no unsubscribe link, as for the verification email.

## 4. Changes by owner

**PR 1: database and shared rules.** Nothing visible.

| Task | Owner | May touch |
|---|---|---|
| 1a. Schema of section 5. Hand the SQL to the human, who creates the migration folder | db-migration | `shared/src/prisma/schema.prisma`, `shared/src/types/**` |
| 1b. `"User"` in `SOFT_DELETE_MODELS`; `assertSeatAvailable(…, client, reserved = 0)` with `reserved` for open invitations; export `isBlocked` with its `select` | backend-dev | `shared/src/prisma/index.ts`, `shared/src/quota/index.ts` |
| 1c. Delete invitations in `eraseData`; export: `invitations` (without the hash), and removed users through `...includeDeleted`; refuse a removed person as assignee in `ownership.ts:27`, whose `findUnique` isn't filtered | backend-dev, crm-service | `services/crm-service/src/**` |
| 1d. Leave removed users out of the nested list and count (`organizations.ts:19,31`); relations aren't filtered. The other nested lists of users ask for admins only, which a removed person no longer is | backend-dev, platform-service | `services/platform-service/src/**` |
| 1e. Tests of section 7, PR 1 | qa | tests |

**1b affects every service.** Architect's sign-off: yes. It only leaves out rows that don't exist yet; the new parameter is optional. `findUnique` and relations are not filtered, so reviewers search for `user.findUnique` and `users:`. Expect a small merge conflict with CAL-076 in `quota/index.ts`; merge after it.

**PR 2: the team page.** Useful on its own.

| Task | Owner | May touch |
|---|---|---|
| 2a. `services/team.ts`, the `DELETE` route | backend-dev, campaign-service | `services/campaign-service/src/**` |
| 2b. `/settings/team` with the member list; `actions/team.ts`; `team-manager.tsx` through Server Actions, with "Remove" and its dialog; a "Team" card on `/settings`. Refusals through `explained()` | frontend-dev | `frontend/src/**` |
| 2c. Tests | qa | tests |

**PR 3: invitations.**

| Task | Owner | May touch |
|---|---|---|
| 3a. `routes/invitations.ts`, mounted in the auth router; `displayName` and the email helper move to `lib/`; invitation allowance in `emailBudget.ts` | backend-dev, auth-service | `services/auth-service/src/**` |
| 3b. The template, and its line in `routes/send.ts` | backend-dev, notification-service | `services/notification-service/src/**` |
| 3c. Checklist: leave out "Invite a teammate" when the plan has one place | backend-dev, campaign-service | `routes/onboarding.ts` |
| 3d. `seatLimit` in `firstPlans` | backend-dev, billing-service | `services/billing-service/src/services/planChange.ts` |
| 3e. The pages below | frontend-dev | `frontend/src/**` |
| 3f. Tests | qa | tests |

| Place in the frontend | Change |
|---|---|
| `(auth)/accept-invitation/page.tsx` (new) | Built like reset-password with `AuthShell`: the address (fixed), organisation, role, name, password with `password-checklist.tsx`, links to the terms and privacy policy. Then "Sign in". Someone signed in as another user is told to sign out first |
| `actions/team.ts` | Invite, list, resend, withdraw; preview and accept with `clientIpHeader()`, so that `edge`'s limit per visitor counts |
| `/settings/team` | Form, places used, open and expired invitations. With one place: "Your plan is for one person" and a link to billing. Hint: "If someone already uses Callora with this address, invite another address" |
| `team-manager.tsx` | No Viewer in the choice, unless someone has it; words for the roles; texts for an admin and for others |
| `choose-plan.tsx`, `plan-controls.tsx` | People per plan; before a downgrade: "If you have more people than the new plan allows, everyone keeps access, but you can't invite anyone." |
| `marketing/Pricing.tsx:13,29`, `(marketing)/pricing/page.tsx:30` | "1 user" becomes the approved numbers, for Pro on both pages |

**Separate item, before PR 3 is released** (outside CAL-259; for the product-owner): *Members can remove do-not-call entries and switch practice mode off.* Add `requireRole("ADMIN")` in calling-, lead- and campaign-service on the four routes of section 2. A read-only Viewer is another item.

## 5. Schema

```prisma
model TeamInvitation {
  id             String       @id @default(cuid())
  organizationId String
  organization   Organization @relation(fields: [organizationId], references: [id], onDelete: Cascade)
  email          String       // lower case
  role           Role
  tokenHash      String       @unique // SHA-256; the token is only in the email
  invitedById    String       // User.id, without a relation, like AuditLog.actorId
  expiresAt      DateTime
  createdAt      DateTime     @default(now())

  @@unique([organizationId, email])
}
// User:         deletedAt DateTime?   (removed from the team)
// Organization: teamInvitations TeamInvitation[]
```

For the human, as `migration.sql` in a new folder, for example `20261229000000_team_invitations`:

```sql
ALTER TABLE "User" ADD COLUMN "deletedAt" TIMESTAMP(3);

CREATE TABLE "TeamInvitation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "invitedById" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TeamInvitation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TeamInvitation_tokenHash_key" ON "TeamInvitation"("tokenHash");
CREATE UNIQUE INDEX "TeamInvitation_organizationId_email_key" ON "TeamInvitation"("organizationId", "email");
ALTER TABLE "TeamInvitation" ADD CONSTRAINT "TeamInvitation_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
```

Additive: the running version ignores both. Recent migrations didn't commit `shared/src/prisma/generated`; don't either.

**Lists that tests check:** `org-deletion.check.mjs`: `CLASSIFIED.erased` (line 184) and `DELETED_TABLES` (line 495). `_isolation.mjs` finds the model by its `organizationId`. `tests/_helpers/tenantDb.ts:45` copies the soft-delete list: add `user`.

**At deploy:** the migration runs first (`deploy.yml:194`), then the new code. Before PR 3, look at `seatLimit` of the plans in the live database, because the seed never changes an existing one, and correct it in the admin API. `TENANT_APP_ORIGIN` must be the public address (already needed for password resets). No new secret or setting.

## 6. Cross-cutting checks

| Check | Where |
|---|---|
| Tenant scoping | Every read and write filters by `organizationId` from the session. Preview and accept take it from the row found by the token's hash |
| Quota | Seats under the lock; the email is metered as `EMAIL` in notification-service |
| Spend cap | Doesn't apply: no call, search or AI. An invitation costs less than the cap can count; the daily limit bounds it |
| `getSecret()`, webhook signatures, DNC, call windows | Don't apply. No new vendor or secret |
| Consent for email | One email at a colleague's request, limited per mailbox. Add it to the lawyer's list, with the postal address of CAL-218 |
| Audit log | Sent, withdrawn, accepted, removed, in the same transaction as the change |
| Logs | Never the token, address or link; errors through `describeVendorError` |

## 7. Tests required

**PR 1.** Real database: deleting an organisation removes its invitations and nothing of another's; it also replaces the name of a member removed earlier (`removed+…`); the late pass repeats without changes. A removed user is missing from `findMany`, `findFirst` and `count`, but is still a note's author. The export has both, without the hash. Seat helper: with `reserved`, at the limit and above it.

**PR 2.** `campaign-isolation.check.mjs`, new route: A with B's member → 404, B's own → 200. Cases:
- The person's old login gets 401. Their keys are revoked, others' and B's aren't. The Zapier token goes only for an admin, and B's stays. A's invitations by that admin go.
- A note still has its author's name. Unfinished work belongs to the caller, finished tasks are unchanged, and B's rows with the same shape are untouched.
- Two admins remove each other, and one removes while the other demotes, 10 rounds: one admin is left each time. Yourself: 400. Member: 403. The old address can be used for a new account.
- The existing role tests stay green unchanged.

**PR 3.** `auth-isolation.check.mjs`: `GET`, `POST`, `resend` and `DELETE` in `ROUTES` (B's id → 404; `organizationId` in the body is ignored); preview and accept in `ELSEWHERE` as `OPEN`, with cases of their own. Seed a plan with places for both. The stand-in for `notification.test` reads the token from the email. Cases:
- Accepting A's invitation creates a verified user in A with the invited role, also if the body names B, another address or `ADMIN`.
- The same token 10 times at once: one user. Three tokens and one place: one user, and the other two invitations are still there. 10 invitations at once for two places: two.
- An address with an account at B: the admin's answer is the same as for an unknown one, except for id and address; accepting gives 409, and B's user is unchanged in every column.
- Expired, withdrawn, resent (old link), unknown: the same status and body. Organisation overdue, suspended, cancelled, being deleted: refused, and usable once it is open again.
- An inviter who is demoted or removed: their link stops.

Unit tests:
- Member and Viewer 403; `VIEWER` as role 400; an operator signed in as the customer 403.
- Limits: 21st email of a day, 4th to one mailbox with `+tag` and capitals; neither uses up password emails.
- The stored row holds no raw token, and neither do answers or logs. Failed, unclear and refused emails give the right `email` value.
- Template: escapes, and holds only the address and the link. `email-templates.test.ts` gets `teamInvitation`; it only looks at files that contain `/internal/send-email`, so it must also find callers of the moved helper.
- Sign-up with an invited address still makes a separate organisation; the invitation then says the address has an account.
- Checklist without the item on a plan with one place. Frontend typecheck and lint; try the page by hand with two browsers.

## 8. Order, risks, rollback

**Order.** 1a, then 1b to 1e in parallel. PR 2 and 3 need PR 1 and are otherwise independent, except for the shared `/settings/team` page: PR 2 first. In PR 3, 3a to 3d run in parallel, then 3e. The rights item goes out before PR 3. Security review for each PR.

| Risk | Answer |
|---|---|
| A forgotten filter shows a removed person | They can't sign in even then: version, role, address and password have all changed |
| Invitations as spam | Paying customers only, 20 a day, 3 per mailbox a day, no free text |
| Mailbox counts reset at a restart | At most 3 more per mailbox; the limit per organisation holds |
| The link is forwarded | Whoever has it can join, as with any such link. It lasts 7 days, and the admin sees the new member |
| Someone signed up with a colleague's address before them | They can't accept. An operator helps, or they use another address |
| An admin removes the others | Intended: every admin can. The audit log shows it |

**Rollback.** PR 3: revert; open links then lead nowhere, members stay. PR 2: revert; removed people stay locked out. PR 1 must stay once someone was removed, or they show up in lists again; the table and column can stay in any case.

**Found on the way, not part of this:** the API keys page calls `/developer/api-keys` (`frontend/src/app/actions/api-keys.ts:18,25,34`), but auth-service only has `/developer/keys` (`developerKeys.ts:120,155,182`). So customers probably can't see, make or revoke keys. Suggested item: *The API keys page calls an address that doesn't exist* (bug, frontend-dev).

## 9. Questions for Kavinda

1. **How many people per plan?** Recommendation: trial 1, Starter 3, Pro 10, as the pages used to say and the plan table is set up. Admins count, and an open invitation holds a place until it is accepted, withdrawn or expired.
2. **What happens to a removed person's work?** Recommendation: open tasks, deals and leads go to the admin who removes them. Notes and history stay and keep the person's name.
3. **What if a customer moves to a smaller plan with too many people?** Recommendation: everyone keeps access, but nobody can be invited until enough are removed. The other way is to refuse the change until they remove people.
4. **What may a normal member do?** Today a member can take numbers off the do-not-call list and switch practice mode off, so that real calls start. Recommendation: admins only, before invitations go live. And offer only "Admin" and "Member" for now: "Viewer" exists, but can do everything a member can.
5. **What does the invitation say?** Recommendation: only the email address of the person who invites, not the company's name. Otherwise a customer could send any text to strangers in our name. The company's name shows once the link is opened.

## Log

- 2026-12-28 architect: plan written
- 2026-12-28 main session: Kavinda accepted all five recommendations (D-032); schema added
- 2026-12-29 main session: part 1 reviewed (PASS WITH NOTES, recheck PASS). Part 2 built: the last-admin rule also covers removals, open deals someone owns move too, finished ones stay
- 2026-12-29 main session: part 2 merged (#179). Part 3 built. Differences from section 3: the token is in the part of the link after "#", which browsers don't send, so it can't reach a server log; sending an invitation again makes the admin who does it the inviter, so the link stops when that admin loses the role

## From the review of part 1

**Part 2**
- An unchanged assignee who was removed must not make `PATCH /api/tasks/:id` or `PATCH /api/deals/:id` fail: leave the field out of the check when it doesn't change. Done.
- A deal that is reopened while it belongs to someone removed: the page offers another person. No page changes the assignee yet, so this is CAL-277.

**Part 3**
- Refuse an organisation without a subscription before `assertSeatAvailable`, which lets it pass.
- Call `assertSeatAvailable` while the organisation is locked. `reserved` counts unexpired invitations only, without the one that is being accepted or sent again.

**Deploy:** the migration takes short locks on `User` and `Organization`, so run it at a quiet time.
