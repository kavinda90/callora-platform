# CAL-259 security review, part 3 of 3: inviting people and joining

**Verdict: PASS WITH NOTES.** It can be merged. All findings are low.

Branch `cal-259c-invitations`, commit 79d8544, reviewed 2026-12-29 against `origin/main` (1925b96), with the plan, D-032 and the reviews of parts 1 and 2.
I read the code and its tests, and ran one test file (`auth-service/src/__tests__/invitations.test.ts`, 17 tests, all pass). I didn't rerun the suites or the checks on a real PostgreSQL, and didn't open the pages in a browser. No email was sent and no `.env` file was used.

## What was checked

| Question | Result |
|---|---|
| Joining: organisation, role, address | Good. All three come from the row found by the link's hash. The request gives only the link, a name and a password |
| Single use, expiry, resend, withdrawal | Good. Under the lock, the row is deleted by id, hash and expiry, and exactly one must go. A refusal afterwards brings it back. A resend replaces the hash, so the old link stops |
| Work for strangers | Good. A malformed link is refused without the database, an unknown one after one indexed lookup. The password is hashed only for a link that works |
| Preview | Shows address, role and organisation name, only to someone with a working link. Refusals don't give the customer's reason |
| Password and name | The same rules as sign-up. See finding 4 for the tests |
| Address that already has an account | Refused, also when stored with capitals, and the account isn't changed. A removed person's address is free again |
| Who may invite | Good. Admins only, with a confirmed address, both read again under the lock. Blocked, being-deleted and plan-less organisations are refused. Operators can't invite, resend or withdraw |
| Seats | Good. Members, open invitations and the new one are counted under the lock. Joining counts again |
| Does the admin learn of an account elsewhere? | No. The invite looks only at the caller's own organisation, so status, text, timing and count are the same. The email outcome depends on the mail server and the caller's own limits. The mailbox limit gives a different hint, finding 3 |
| The email | Fixed subject and text. The customer's only text is the inviter's confirmed address, escaped |
| Limits on emails | 20 a day per organisation, counted from audit rows under the lock, so resends, withdrawals and restarts don't reset it. 3 a day per mailbox from all organisations, in memory. A trial has one place, so it can't invite |
| The link's secret | Only its hash is stored. It isn't in answers, audit rows or our logs. It is after the "#", so it reaches neither Caddy's log nor a Referer. Sentry's filter cuts it off and drops request bodies. It stays in the browser history, but is useless once used or after 7 days |
| Lock order | Good. Invite, join, role change, removal and organisation deletion all lock the organisation first. A password reset and a sign-up never wait for that lock while they hold something the others need. If a sign-up takes the same address at the same moment, the unique address decides and the person gets the normal refusal |
| Moved email helper and `displayName` | Same behaviour. Sign-up, verification and password emails send the same body, have no new time limit, never throw, and ignore the new result. A 502 or a failed call is logged without the address, as before |
| Rate limits | Both public routes are under `/api/auth`, which is limited per visitor in the gateway and in `edge`. The page passes on the visitor's address, so the limit counts the visitor and not our own server |
| Compliance, webhooks, sign-in planes, vendor secrets, off-limits files | Not touched |

## Findings

### 1. Low: the page can show one invitation and accept another
`frontend/src/app/(auth)/accept-invitation/accept-invitation.tsx:29`, `:45`, `:52`

The link is read once for the preview and again when the form is sent. If only the part after "#" changes, the browser doesn't reload the page. So:
- Someone who pastes a newer link into the same tab still sees "no longer valid", although the new link works.
- With a valid page open, the form would use the new link while the page still shows the old address, organisation and role.

The service still creates only what the used link says, so nobody gets more rights. In the same file, a failed sign-out (line 52) shows no error.
*Fix:* keep the link that was previewed and send that one. Load the preview again on `hashchange`. Show an error if signing out fails.

### 2. Low: expired invitations keep the address of someone who never joined
`services/auth-service/src/lib/invitations.ts:2`, `services/auth-service/src/lib/invitations.ts:148`

The comment and the plan say that a row exists only while its invitation can be used. But an expired one is deleted only if the same address is invited again, or if an admin withdraws it. Otherwise the address of someone who never answered stays until the organisation is deleted.
*Fix:* delete invitations some time after they expire, for example 30 days, in an existing daily job or under the lock at the next invitation. Correct the comment.

### 3. Low: the limit per mailbox is a rough one, and gives a small hint
`services/auth-service/src/lib/emailBudget.ts:18`, `services/auth-service/src/lib/invitations.ts:123`

It recognises capitals and "+" tags, but not every way in which a provider delivers several addresses to one mailbox. After a restart it starts again. The 20 a day per organisation still holds, and only paying customers can invite.
The refusal "This address got several invitations already" can also come from invitations by other customers. An admin then learns that others invited this address, but not who, nor whether it has an account.
*Fix:* none needed for the merge. A neutral text, such as "We can't send more invitations to this address today", removes most of the hint.

### 4. Low: some of the rules for joining have no test
`services/auth-service/src/__tests__/invitations.test.ts:1`, `tests/integration/auth-isolation.check.mjs:128`

No test fails if one of these is lost:
- A weak password or a name with a link is refused when joining. Only sign-up and password reset test their own calls.
- The password isn't hashed for a link that doesn't work.
- Joining at the same moment as a withdrawal, a demotion of the inviter, or a sign-up with the same address. The code is right; only ten uses of one link and three links for one place are tried at once.

*Fix:* add the first two as unit tests, and one case for the last on the real database.

### 5. Low: a guard no longer sees who sends email in auth-service
`tests/blocked-org-guard.test.ts:37`, `tests/blocked-org-guard.test.ts:159`, `services/auth-service/src/lib/notify.ts:15`

The guard counts the places that call the email route. Until now the helper was private to `auth.ts`. Now any file in auth-service can import it, and the guard still counts one place. A later email that must not go out for a blocked customer would pass unnoticed. Today's callers are right.
*Fix:* also list the files that import `sendNotificationEmail`: `routes/auth.ts` and `routes/invitations.ts`.

### 6. Low: a few texts don't match what happens
- `services/auth-service/src/routes/invitations.ts:39` with `frontend/src/lib/refusal.ts:7`: after 30 changes in an hour the page says to wait a minute. It can take up to an hour.
- `frontend/src/app/actions/team.ts:114`: a visitor over the limit of `/api/auth` reads "Something went wrong. Please try again." Trying again at once doesn't help. That limiter gives its text as `error`, which the page doesn't show.
- `frontend/src/app/(dashboard)/settings/team/page.tsx:30`: if the invitations can't be loaded, the form is missing without a word, under a heading that says "Invite people".

*Fix:* a `message` in each of the two limits, and one line when loading fails.

### 7. Low: the price pages depend on the live plans, and don't mention the trial's one place
`frontend/src/app/(marketing)/pricing/page.tsx:30`, `:42`, `:69`, `frontend/src/components/marketing/Pricing.tsx:13`, `:29`

"Up to 3" and "Up to 10 people" match D-032 and the plans we create on a new database. An existing plan is never changed by that, and I can't see the live one. If it still says 1, the pages promise something that doesn't work.
Both plans have the button "Start Free Trial", but a trial is for one person. The answer about the trial names its calls and leads, not this.
*Fix:* check `seatLimit` in the live plans before release, as the plan asks. Add "for one person" to the answer about the trial.

## Do the tests prove what they claim?

- **Organisation, role and address can't be chosen:** yes. The request names B, another address and Admin, and the stored user is checked, then signs in.
- **One use, last place, two places:** yes, for the results, on a real database.
- **The admin can't tell:** yes for status and body. Timing isn't measured, but the code never looks elsewhere. The capitals case really changes B's stored address, and B's whole row is compared.
- **Same answer for every dead link:** yes, for preview and joining. The replaced link is tested separately, by status only.
- **On hold:** yes, for all four states, and the link works again afterwards.
- **Secret:** yes for the answer, the row and the audit row. The unit test looks for the address in the error log, not for the link; the helper logs neither.
- **Limits:** yes, for the 21st email of a day and the 4th to one mailbox. The unit tests use a stand-in for the seat limit and say so; the real one is tested on the database.
- **Changed guards:** `tenant-auth-guard` is as strict as before and lists the routes of both files. `email-templates` looks at more files than before. The new entry in `crash-guard` is right, because every caller returns the promise to a route that catches errors. `blocked-org-guard` is slightly weaker, finding 5.

## Summary for the human

People can be invited and can join safely. The link alone decides the organisation, role and address, works once, and stops after a resend or withdrawal. No customer can see whether someone has an account elsewhere, and the email can't carry a customer's own text. Nothing blocks the merge. Before release, check that the live plans really allow 3 and 10 people. I would also fix finding 1, because someone who gets a second link may well open it in the same tab, and decide how long expired invitations are kept. The rest is small.

## After the review (main session)

Not rechecked by the reviewer.

- **1, fixed:** the form sends the link that was previewed, another link in the same tab loads its own preview, and a failed sign-out is shown.
- **2, fixed:** campaign-service's daily job deletes invitations 30 days after they expired. The comment is corrected.
- **3, text fixed:** the refusal no longer says that there were other invitations. The limit itself stays as it is.
- **4, tests added:** weak password, bad name, no hashing for a dead link; joining while the invitation is withdrawn or the address is taken, on the real database. A demotion at the same moment isn't tested: it is in another service and deletes the invitation under the same lock.
- **5, fixed:** the guard lists the files that use the email helper.
- **6, fixed:** all three texts.
- **7, text fixed.** `seatLimit` in the live plans still has to be checked before release.
