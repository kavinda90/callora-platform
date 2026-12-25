# CAL-160 and CAL-161 — security review

Branch `cal-160-account-email` (7c65687) vs `origin/main` (cf14268). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-160-account-email.md`

**Verdict:** FAIL, for one problem with a small fix.

The two main goals are met: spelling no longer leads to a second account or to someone else's, and a stranger can't get a verified account without the owner's mailbox. But the owner now needs a password reset to take the account over, and a stranger can keep that reset from ever being sent (finding 1). So criterion 4 doesn't hold against someone who tries.

No off-limits file is changed. No migration, no new dependency.

## Findings
**1. Medium, blocks the merge: a stranger can keep the owner of an address out.** `services/auth-service/src/routes/auth.ts:345`.
Until the address is verified, resets share the mailbox's five emails an hour with sign-up and resend.
*Run:* a stranger signs up with the victim's address, then sends five resend requests at the start of each hour. The owner's reset request got `{"success":true}` and no email in three hours in a row. The owner's own password doesn't verify the link (401), and signing up says "User exists". Five requests an hour stay below the limit of 10 per visitor. The owner only gets through by asking before the stranger does in some hour.
On `main` the owner could open the link, which verified the account, and then had an allowance of their own for resets (*read*). This branch rightly closes that way, so the reset has to work.
Fix, *tried*: give an address without a `+tag` its own allowance for resets, verified or not: `user.emailVerified || !user.email.includes("+") ? user.id : undefined`. A stranger who uses that up has sent the owner five working reset links. The reset then arrived in all three hours, also when the stranger used up the mailbox's allowance through `kim+1@`. One mailbox gets at most ten emails an hour, as already accepted in CAL-145. Two tests in `signupAbuse.test.ts` that expect five in total need new numbers ("counts the sign-up email…" and "counts password and verification emails together…"). An unverified address with a `+tag` can still be blocked this way.

**2. Low: "too many requests" looks like a broken link.** `frontend/src/app/(auth)/verify-email/verify-email-client.tsx:46`.
Every error except a wrong password removes the form. After a 429 or a server error the page says "Verification failed" and offers only "Back to sign in", although the link still works after a reload (*read*). Fix: keep the form, except for an invalid or expired link.

**3. Low: checks without a test.** See question 7. The admin login has none for this change.

**4. Low: an old document still lists the GET.** `BUILD_SUMMARY.md:87`.

## Answers
**1. Spelling.** No way into another person's account.
- **Unicode** (*run*): Turkish `İ` and `ı`, long `ſ` and full-width letters find nothing. The Kelvin sign does become `k`, so `Kim@` (Kelvin) logs in to `kim@`, but only with that account's password. Sign-up and forgotten password refuse all of these. Emails always go to the stored address, never to the typed one.
- **Spaces** (*run*): login ignores them at the ends, also a non-breaking space. Sign-up refuses them.
- **An old account with capitals** (*run*): it only opens when typed exactly as stored. Someone can sign up with the lower-case spelling beside it. That gives no access to the old account, but from then on other spellings lead to the new one. The plan accepts this if none exist at go-live.
- **Blocking:** finding 1.

**2. A verified account for a stranger.** Not found.
- **Order:** sign-up, resend and reset in any order leave the account unverified. Verifying needs the link, which only goes to the mailbox, and the current password. After a reset the stranger's password gets 401 for both verifying and login (*the branch's own test, run*).
- **Race** (*run*): if a reset lands between the password check and the write in `handleVerify`, the account becomes verified with the owner's new password. The stranger's login gets 401. Harmless.
- **Sessions from before:** none, because login refuses unverified accounts, and a reset raises `tokenVersion` (*read*).
- **Raw-token fallback** (`auth.ts:242`): the stored hash also works as a token (*run*), so someone who can read the database doesn't need the mail. They now need the password too. Older; remove it, since links last 24 hours.
- **What remains of the stranger:** the name and company they typed. The owner sees both in the welcome email and in the app.

**3. The endpoint.**
- **What it reveals:** "wrong password" appears only with a valid, unexpired link. Without one the answers are as before.
- **Guessing passwords:** needs a link from the mailbox, and someone with the mailbox can reset the password anyway.
- **Limits** (*run*): counted together with login, in `edge` (200 in 15 minutes) and in the gateway (20), also as `//verify-email` and with capitals. The page passes the visitor's address on (*read*).

**4. The removed GET.** Nothing used it except the page, which now sends a POST. Links in emails already sent open the page, so they still work (*read*).

**5. Admin login** (*run*).
- `KIM@X.test` finds `kim@x.test`, only with that account's password. Two accounts that differ in capitals don't mix when typed as stored.
- Spaces and the Kelvin and Turkish letters are refused (400).
- An admin stored with capitals must type it exactly.
- Limits are unchanged: 60 a minute and 200 in 15 minutes. There is no reset or verification for admins.

**6. The page** (*read*).
- **Password:** only in the body of the POST. The field has no `name`, so it can't end up in the URL even if the form is sent before the scripts load. Sentry's filter drops bodies and query strings.
- **Token:** in the URL and the browser history, as before. It is useless after verifying, and before that it needs the password. Caddy's log also holds the full address of each page (from my knowledge of Caddy, not run); see the older problems.
- **Getting stuck:** with an expired link the way is reset, sign in, resend, and it works. The only dead ends are findings 1 and 2.

**7. Tests.** I broke 20 conditions one at a time; 15 were noticed, among them every removal of the password check and both ways of bringing the GET back. Not noticed:
- **Worth a test:** admin login without the lower-case lookup; admin login without the as-typed lookup; resend looking up the address only as typed; the password checked before the link's expiry.
- **Harmless:** no trimming in the first lookup, because the second one trims.

Finding 1 also needs a test.

## What I ran
In a copy, now deleted, with fake keys and no outside requests.
- **Tests:** auth-service (246), notification-service (1,266) and platform-service (50) pass. Root tests: 1,142 passed; the three files that failed did so because the copy had no git history, and passed (55) once it had a repository.
- **Type checks:** auth-service, platform-service and the frontend are clean. ESLint shows nothing for the changed frontend files.
- **My own requests** against the real routes with an in-memory database, and the limits through the real `edge` and gateway.

Not run: the page in a browser, Postgres, Caddy, Docker, `main` itself.

## Suggested backlog entries (older problems)
- **Medium:** password reset links are in Caddy's log with their token and work for an hour (`Caddyfile:84`, by reading). Leave the query out of the log.
- **Low:** remove the raw-token fallback (`auth.ts:242`).
- **Low, with CAL-162:** a login without a password answers 500 for an existing address and 401 for an unknown one (`auth.ts:178`, by reading).
- **CAL-030:** the check for stored capitals, admins included, is already there. The documented `seed:admin` script doesn't exist in `platform-service/package.json`, so the first admin is made by hand: store that address in lower case.

## Summary for the human
Capitals no longer matter when signing in, and nobody can get a verified account under someone else's address without that person's mailbox. One gap remains: a stranger who signs up with someone's address can, with five requests an hour, stop that person from getting the password reset they now need to claim it. The fix is one condition plus tests, and I tried it. With finding 1 fixed and tested I would pass this; the others are small and can follow.

## After the review (main session, 2026-12-25)
- **1: fixed** as proposed (`takeResetBudget`), with a test for the attack. An unverified `+tag` address can still be blocked this way: accepted.
- **2: fixed.** The form stays unless the link itself is invalid.
- **3: tests added** for the admin login, resend and the expiry check. **4: fixed.**
- Older problems: the raw-token fallback is gone, and a login without a password answers 401 for every address. Reset links in Caddy's log: CAL-170. The missing `seed:admin` script is on CAL-030.

## Re-review
Commit 62b522f only. Reviewer: security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES

Findings 1 to 4 are fixed. A stranger can no longer stop the owner's password reset. One slower variation can still stop the last step, verifying, once the sign-up link has expired (note A). `main` has the same limit there, so it doesn't block the merge.

**The attack and its variations** (*run*, five requests an hour for 26 hours, checked in hours 1, 2 and 26):

| The stranger uses up | Owner's reset | Owner can verify after 26 hours |
|---|---|---|
| verification emails for the address | arrives | yes, with the newest link the stranger caused |
| the owner's own resets | no new email, but the stranger's requests sent five links; the newest still worked 50 minutes later | yes |
| verification emails for `kim+1@` | arrives | **no**: link expired, resend sends nothing |
| resets for `kim+1@` | arrives | **no**, the same |

**The limit per visitor** (10 an hour in `edge`) counts the visitor's own address, so a stranger can only use it up from the same network. The page then says so (*read*).

**Note A. Low: the resend can still be blocked through a `+tag` address.** `services/auth-service/src/routes/auth.ts`, `/resend-verification`.
It needs a stranger who keeps going for more than 24 hours and an owner who didn't use the sign-up link in that time. The owner has set a password by then, but can't verify. Two ways to fix it, for the backlog:
- Give resends for an address without a `+tag` their own allowance too. One mailbox could then get 15 emails an hour.
- Let a completed reset verify the address: its link went to the same mailbox, and it replaces the stranger's password. *Tried:* only the takeover test fails, because it still expects the separate verify step. The welcome email would have to be sent there too.

**Does anything new open?** Not found.
- **More emails:** at most ten an hour to one mailbox, five of each kind. Many `+tag` accounts still share the mailbox's five, and a test guards that.
- **Raw-token fallback:** gone. The stored hash gets 400.
- **Login without a text password:** 401 before any lookup, the same for every address.
- **The page** (*read*): only a 400 removes the form, and the API sends 400 only for a missing, invalid or expired link.

**Tests** (*run* in a copy, now deleted): auth-service (253) and platform-service (55) pass. Undoing the fix for finding 1 fails two tests; giving `+tag` addresses their own allowance fails one. Not run this time: root tests, type checks, ESLint, a browser.

### Summary for the human
The gap that blocked the merge is closed, and I found nothing new that is worse than before. A very persistent stranger can still delay someone who ignores the sign-up email for more than a day; that is worth a small backlog item.
