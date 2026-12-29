# CAL-259 security review, part 1 of 3: database and shared rules for team invitations

**Verdict: PASS WITH NOTES.** It can be merged. All findings are low. Findings 1 and 2 belong in part 2, before anyone can be removed.

Branch `cal-259-team-invitations`, commit 08c5daa, reviewed 2026-12-29 against `origin/main`, with the plan and D-032.
I read the code and ran three test files (export, linked rows, seat limit; all pass). I compared the migration with the schema using Prisma's offline `migrate diff`. I didn't rerun the full suites or the checks on a real PostgreSQL. No `.env` file was used.

## What was checked

| Question | Result |
|---|---|
| Does any place need to see removed users, but no longer does? | No. The deletion of an organisation uses the client without the filter. The export asks for them. Sign-up, sign-in, password reset and the session check use `findUnique`, which isn't filtered |
| Does the migration match the schema? | Yes: Prisma generates exactly the same SQL. It adds an empty column and a new table, and changes no existing row |
| Can the migration lock or lose anything? | Nothing is lost. It needs a short lock on `User` and `Organization`; see finding 5. The running version ignores both additions |
| Organisation deletion | Removes only the invitations with that `organizationId`, in the same transaction, and erases removed users too. A removed user's placeholder address isn't mistaken for an erased one. Repeating it changes nothing |
| Export | Admins only, limited to the organisation of the session. No link hash, password, or two-factor or verification fields. The columns are listed by name, so a new one isn't exported by itself |
| `assertSeatAvailable` | It has no caller yet, and without `reserved` it gives the same result as before. Sign-up uses the other variant, in a new organisation, so the filter changes nothing there |
| `ORG_STATE`, `isBlocked` | Only `export` was added. No caller or rule changed |
| Secrets, sign-in planes, webhooks, off-limits files | Not touched. The migration is a new folder; no existing one was edited |

## Every query on `User`

**Hidden by the new filter, as wanted:** team list, role change and last-admin count (`campaign-service/src/routes/settings.ts:163-194`), who gets lead and coaching emails, coaching for a member, checklist, Zapier address, test emails, author of call notes, operator sign-in to a customer, verification link.

**Not filtered:**

| Place | Safe once someone is removed? |
|---|---|
| Session check, `shared/src/auth/index.ts:128` | Yes, if part 2 raises `tokenVersion` as planned. See finding 1 |
| Sign-in, sign-up, resend, reset, `auth-service/src/lib/account.ts:14` | Yes, if part 2 replaces address and password and deletes the reset links as planned. See finding 1 |
| API keys, `lead-service/src/middleware/apiKeyAuth.ts:90` | Yes, part 2 sets the role to Viewer and revokes the keys |
| Nested lists of admins: `billing.ts:744`, `dunningWorker.ts:183`, `trialExpiryWorker.ts:125`, `anomalyWorker.ts:99` | Yes, for the same reason: they ask for `ADMIN` |
| Optional emails by address, `ownEmails.ts:24` | Yes, the old address is no longer found |
| Author of a note, person on a task or deal, `notes.ts:20`, `tasks.ts:23`, `deals.ts:22,39` | Intended: the name stays. Someone without a name shows with the placeholder address; part 2 should show "Removed member" |
| Admin pages, `organizations.ts:19,31` | Fixed here |
| Raw SQL of the weekly coaching, `coachingDigestWorker.ts:162` | **Gap**, finding 2 |

## Findings

### 1. Low, for part 2: sign-in and the session check don't look at `deletedAt`
`shared/src/auth/index.ts:128`, `services/auth-service/src/routes/auth.ts:189`, `services/auth-service/src/routes/auth.ts:412`

A removed person is kept out only because part 2 changes their version, role, address and password. No sign-in code checks the mark itself, and the plan gives this task to nobody.
A password-reset request that runs at the same moment as the removal can store its link just after the others were deleted. Using it sets a known password and marks the address as verified again. The person would still need the placeholder address to sign in, which they aren't told, but colleagues can see it on tasks and in the export.
Nothing can happen yet, because nobody can be removed.
*Fix, before part 2 is released:* refuse a user with `deletedAt` in `checkTenantSession`, at sign-in and in `reset-password`. Part 2 should test it with a row that has only `deletedAt` set.

### 2. Low, for part 2: the weekly coaching still finds removed people
`services/campaign-service/src/workers/coachingDigestWorker.ts:162`

This is raw SQL, so the filter doesn't apply. The plan doesn't mention it. A removed person who still has leads with calls that week would get an AI summary that is paid for and then sent to nobody.
Today no service assigns leads to people, so it finds no one.
*Fix:* add `AND u."deletedAt" IS NULL` to the join.

### 3. Low: two of the new rules have no test
`services/crm-service/src/lib/ownership.ts:28`, `services/platform-service/src/routes/organizations.ts:19`, `services/platform-service/src/routes/organizations.ts:33`

No test has a removed user as assignee, and none checks that the admin pages leave removed users out. If either filter were lost, nothing would show it.
*Fix:* in `tenantWrites.test.ts`, a removed user of the same organisation gives 404 on the four assignee routes. The helper in `tests/_helpers/tenantDb.ts` can already do it. For the admin pages, check list and count with one removed user.

### 4. Low, for part 3: the seat check lets an organisation without a subscription through
`shared/src/quota/index.ts:313`

The plan says that such an organisation is refused, but this function returns without an error. It always did, for sign-up. It also takes no lock and doesn't count invitations itself.
*Fix in part 3:* refuse a missing subscription first, call it under the organisation lock with the transaction's client, and count only unexpired invitations, without the one being accepted or resent. The seat test should cover the missing subscription.

### 5. Low: the migration waits for running transactions without a time limit
`shared/src/prisma/migrations/20261229000000_team_invitations/migration.sql:2`, `shared/src/prisma/migrations/20261229000000_team_invitations/migration.sql:25`

It runs while the old version is still serving. Both locks last only a moment, but a long transaction would make the migration wait, and others behind it. If a sign-up runs at exactly that moment, PostgreSQL may stop one of the two. Then nothing is half done, but a stopped migration must be marked as rolled back before the next deploy.
*Fix:* none needed now. Deploy at a quiet time.

### 6. Low, for part 2: finished work of a removed person
`services/crm-service/src/routes/tasks.ts:74`, `services/crm-service/src/routes/deals.ts:79`

Finished tasks and deals keep the removed person. A change that sends the same assignee again is now refused with "Not found". Our pages don't send the assignee, so only a later edit form would notice. A lost deal that is reopened stays with the removed person.
*Fix:* leave the assignee out when it didn't change, and offer another person when a deal is reopened.

## Do the tests prove what they claim?

- **Deletion check:** yes. It compares every column of every row before and after, for both organisations, including a member removed earlier and the invitations. The second run must change nothing. It doesn't add an invitation after the deletion, but the late pass runs the same code.
- **Hidden in lists, still the author:** yes, with the real client and database.
- **Export:** yes. The counts would show rows of the other organisation, and the test looks for the hash column by name. It has no such check for the password; the list of columns shows that it isn't exported.
- **Isolation check:** yes. Each organisation has an invitation of its own, so a missing filter in the export shows.
- **Seat limit:** yes for the arithmetic, at, below and above the limit. It uses a stand-in for the count; the deletion check covers the real one.
- **Assignee and admin pages:** not tested, finding 3.

## Summary for the human

This part only prepares the ground: nobody can be invited or removed yet, and customers see no change. Existing data stays as it is, the deletion of a customer includes the new data, and the export contains no secrets and nothing of other customers.
Nothing blocks the merge. Before part 2 goes live, sign-in should check the "removed" mark itself instead of relying on four other fields, and the weekly coaching should skip removed people. The two missing tests are small and best added now.

## After the review (main session)

| # | Outcome |
|---|---|
| 1 | Fixed. The session check, sign-in, resending the verification email, asking for a reset link and using one all refuse a user with `deletedAt`. Tests use a row with only that field set. |
| 2 | Fixed: the digest query leaves out removed people. |
| 3 | Fixed: tests for a removed assignee on the four routes, and for the admin list and page. |
| 4 | In the plan, part 3. |
| 5 | In the pull request: deploy at a quiet time. |
| 6 | In the plan, part 2. |

## Recheck

**Verdict: PASS.** Commit 725cbda, 2026-12-29. Findings 1, 2 and 3 are fixed. One new low note, nothing to do before the merge. I read the change and its tests and ran nothing.

| Question | Result |
|---|---|
| Finding 1 | Fixed. The session check refuses the mark by itself, for every service. Sign-in, resending the verification email and asking for a reset link treat a removed person as unknown. A reset link that was stored during the removal no longer works |
| Can the new `P2025` handling hide another failure? | No. Only the update of the user can raise it here, when the user is missing or removed, and then the link really is invalid. The other writes are `updateMany`, which don't raise it. Lost connections, timeouts, deadlocks and unique-key errors have other codes and still give 500 and a log line. The transaction is rolled back |
| Answer for a removed person and an unknown address | The same at sign-in, resend and forgot password, and no email or email allowance is used |
| Timing | No new difference. Sign-in compares against the same stand-in hash as for an unknown address. That is better than before: the random text that part 2 stores as the password isn't a bcrypt hash and would have been refused faster. Resend and forgot password stop at the same point as for an unknown address |
| Using an old reset link | Same status and text as an unknown link. It takes longer, because the password is hashed first, but only someone who holds a real link can see that, as with a link used twice at once |
| Sign-up | Still finds removed people, which is right: the address is unique in the database. Part 2 frees it by replacing it |
| Finding 2 | Fixed, in the join itself |
| Finding 3 | Fixed. The tests cover the four assignee routes, and the list, count and page for operators. Each uses a removed user of the same organisation |

**New, low:** `services/auth-service/src/routes/auth.ts:284`. Resending the verification email to a removed person has no test; the other sign-in changes do. *Fix, with part 2:* one case with an unverified, removed user: no email and no new code.

The coaching test only looks for the condition in the SQL text. That is enough for this small change.
