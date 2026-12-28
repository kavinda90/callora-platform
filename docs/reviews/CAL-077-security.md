# CAL-077 security review: former admins, and GoHighLevel "coming soon"

**Verdict: PASS WITH NOTES**

Branch `cal-077-keys-and-ghl`, commit 669b6a8, reviewed 2026-12-28 against `origin/main`. The later commit 3e6e8ff changes only docs.
API keys of a former admin stop working, also in a race. Nothing crosses customers. Findings 1 and 2 are the ones worth fixing
in this PR: 1 is older than the change, but the change makes its result worse.
*Run* = tried in a throwaway copy with a private Postgres 17 (vector column replaced by text). *Read* = by reading only.
The frontend was only read.

## Findings

### 1. Medium: two admins who demote each other at the same time leave no admin
`services/campaign-service/src/routes/settings.ts:182-194`

The role and the number of admins are read before the transaction, without a lock. Both requests see two admins, and both succeed.
*Run:* 40 of 40 tries ended without an admin. This is older than the branch, but now all their keys and the Zapier token go as well,
and nobody in the company can make new ones. No route gives the role back; it takes a change in the database.
*Fix:* in the transaction, lock the organisation's row first (tagged `$queryRaw`, `FOR UPDATE`), then read the caller's role, the
target's role and the number of admins there. That also covers a target whose role changes between the read and the write. Add a case
with two requests at once to `campaign-isolation.check.mjs`.

### 2. Low: the check on a key's creator can disappear without a failing test
`services/lead-service/src/middleware/apiKeyAuth.ts:88-95`, `services/lead-service/src/__tests__/publicV1Auth.test.ts:29`

If `createdBy` is no longer loaded, the check counts every key as one whose creator is gone, and lets it in. *Run:* with that line
removed, the unit tests pass (the stand-in always returns the creator), the lead check passes (its keys have no creator), and the
build in CI's order passes, because it doesn't see Prisma's types (CAL-043). This check is the only protection for keys from before
this change and for a key made in the same moment.
*Fix:* in `lead-isolation.check.mjs`, use a key with a creator, change that person's role in the database and expect 401.

### 3. Low: a Zapier token can still be made in the moment of the demotion
`services/crm-service/src/routes/webhooks.ts:80-92`

The route checks the role, reads the token, then writes a new one without a condition. If the demotion is saved in between, the former
admin has a token that works, and unlike a key it isn't checked again when used. It has to be a request already running at that moment.
*Run:* 2 of 200 tries in one run, 0 of 200 in another. The same route also gives two admins who open it first at the same time
different addresses, one of them dead. *Run:* 40 of 40. That part is older than the branch.
*Fix:* write only if there is no token yet and the caller is still an admin, under the lock of finding 1, and return what is stored.

### 4. Low: webhooks connected through Zapier outlast the address, and can't be removed from Zapier
`services/crm-service/src/routes/webhooks.ts:140-156`, `frontend/src/components/team-manager.tsx:89`

After the token is cleared, Zapier's request to remove its webhook gets 401 and the webhook stays active. *Run.* So switching a Zap
off no longer stops the data, and connecting again, as the dialog advises, adds a second webhook: events arrive twice.
Also, no page shows the Zapier address (`getZapierTriggerUrl` isn't used anywhere), so "connected again" has no place to do it. *Read.*
*Fix:* say in the dialog that existing Zapier connections keep sending until they are deleted in the webhook list.

### 5. Medium, follow-up: an admin can't tell which webhooks a former admin added
`services/crm-service/src/routes/webhooks.ts:127-137, 224-236`

Webhooks keep sending call, lead and deal events to the address the former admin chose. The plan accepts this and the dialog says so.
But the list has no "added by", and a webhook added through Zapier writes no audit row. *Run*, both. So "check your webhook list"
can't be followed with certainty.
*Fix:* a backlog item: store who added a webhook and whether it came through Zapier, show it in the list, and write the audit row.
Until then the dialog could say "check every address in your webhook list".

### 6. Low: a key that was only refused works again if the person becomes admin again
`services/lead-service/src/middleware/apiKeyAuth.ts:92-96`

Keys from before this change, and one made in the moment of the demotion, are refused but not marked as revoked. The key list shows
them as active, and they work again after a promotion. *Run.* Zapier tokens known to people demoted before this change also stay
valid. Callora isn't live, so there may be none.
*Fix:* when someone becomes admin, revoke their unrevoked keys in the same transaction. Before go-live, check once for old cases.

### 7. Low: the audit row
`services/campaign-service/src/routes/settings.ts:221-233`

It is written in the same transaction, names no person and shows in the customer's log. Two gaps: it doesn't say the new role, and
`zapierTokenReplaced` is true when the token was only removed. Giving someone the admin role isn't recorded at all, which matters
more: a second admin made shortly before a demotion leaves no trace. That is older than the branch.
*Fix:* add the old and new role, name it `zapierTokenRemoved`, and write a row for every role change.

### 8. Low: no test notices if the writes leave the transaction
`services/campaign-service/src/__tests__/settings-role-change.test.ts:20-22`

*Run:* with keys, token and audit row written outside the transaction, the unit tests and the Postgres check pass. If a write then
failed, part of the change would stay.
*Fix:* a case where the audit row fails, expecting the role to be unchanged.

### 9. Low: GoHighLevel leftovers
- `frontend/src/app/(dashboard)/integrations/ghl/page.tsx:61-70`: if the connection can't be loaded, a customer who has one sees the
  error and "Coming soon". Show the note only without an error. The text at the top of the page still describes a working integration.
- `docs/public/mint.json:51` still lists a GoHighLevel page, which doesn't exist.
- The route that starts a connection still answers admins, as planned. It keeps its checks, so this is no security problem.

## What else a former admin may still have

| What | After the change | Should this PR cover it? |
|---|---|---|
| Login sessions, all services | End at once: version and role are compared on every request | Covered |
| API keys they made | Revoked, and refused by role | Covered |
| API keys of other admins | Keep working. Shown once, to the person who made them | No; the admin can revoke them |
| Zapier token | Removed, except finding 3 | Covered |
| Webhooks, by hand or through Zapier | Keep sending | No; finding 5 |
| Signing secrets of webhooks they saw | Stay valid. They give no access to Callora, but could be used to imitate it to the receiver | No; the dialog could advise new secrets |
| Google, Outlook or GoHighLevel account they connected | Stays connected; bookings and contacts keep going there | No; mention it with finding 5 |
| A second account they made admin | Stays admin | No; finding 7 makes it visible |
| Password reset and email links | Only for their own account, with its new role | Nothing to do |

## Checked and fine
- **Tenant isolation:** the target is looked up with the caller's organisation from the session. Keys and token are limited to it.
  *Run:* removing either limit fails the unit test and the Postgres check.
- **A key made during a demotion** is refused when used, because the creator's role is read each time. *Run.*
- **Other places that check these:** only `apiKeyAuth` accepts an API key, and only on `/api/v1`. Only the two Zapier routes accept
  the token. *Read.*
- **Other ways to lose the role:** none. The role is written only at sign-up and in this route. Deleting a customer removes keys and
  token itself. There is no way to remove a team member yet. When one is built, it must revoke that person's keys: a key without a
  creator is accepted.
- **Refused keys** aren't counted or charged, and get the same answer as an unknown key.
- **No change** to calls, emails, opt-outs, spend caps, webhook signatures, secrets or the files in CLAUDE.md section 7.
- The unit tests of both services and the campaign, lead and CRM isolation checks pass on the unchanged branch. *Run.*

## Summary
The change does what D-026 asks: a former admin's API keys stop at once and the Zapier token is removed, for that customer only.
It can be merged. Best fixed first: two admins demoting each other can leave a company without any admin (finding 1), and the
check that protects older keys needs a test that would notice its loss (finding 2). The dialog should also be corrected about Zapier
(finding 4). The largest remaining gap is known and accepted: webhooks a former admin added keep sending customer data, and the list
doesn't show whose they are (finding 5). It should be a backlog item before go-live.

## After the review (main session)

Not rechecked by the reviewer.
- **1, 3:** fixed with a lock on the customer's row, also for making a Zapier token. Two admins who remove each other are tried ten times on a real database.
- **2:** the lead check now uses a key whose creator lost the role.
- **4:** the dialog no longer promises that Zapier can be connected again.
- **5:** CAL-254.
- **6:** a promotion revokes old keys too. Zapier tokens that people demoted earlier know stay valid until the next demotion; Callora has no customers yet.
- **7, 8:** the audit row holds both roles and is written for every role change; a test fails if a write leaves the transaction.
- **9:** no "Coming soon" next to an error, and `mint.json` no longer lists the page.
