# CAL-162 security review: a password reset cancels other links and verifies the address

Branch `cal-162-reset-links`, commit e7a9ac1 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged.

*Run* means the auth-service tests, also against changed copies of the route in a temporary directory. *Read* means by reading only. No database or vendor was used.

## Findings

### 1. Low, new: no test notices if the lock order changes
`services/auth-service/src/routes/auth.ts:406-416`. Claiming the link before updating the user still passes all 71 tests in the three files concerned (*run*). On PostgreSQL, two resets with two links could then deadlock, and one would get a 500 (*read*). The fake database runs transactions one after the other (`helpers/fakeDb.ts:139-154`), so it can't show this.
*Fix:* one test that checks that the user is updated before any link in the transaction.

### 2. Low, known and accepted before: the welcome email greets the owner with the stranger's text
`services/auth-service/src/routes/auth.ts:429`. After a takeover, the email holds the name and company typed at sign-up (*read*). The CAL-160 review noted this for the separate verify step; now the reset alone sends it. The text is escaped, at most 80 characters, and can't hold `://` or `www.`.
*Fix, optional:* send it without name and company after a reset; the template has neutral words for both.

## Older than this branch
- **Low:** sign-up answers "User exists" (`auth.ts:109`), so anyone can still learn whether an address has an account, whatever the timing (*read*).
- **Low:** forgot-password saves a row only for a known address (`auth.ts:357`), which takes slightly longer. It doesn't wait for the email (*read*). Little is gained by fixing it while sign-up tells.

## Answers
- **Two resets at once.** The second waits at the user row, then finds its link used or cancelled, and its password is rolled back (*read*; the result, but not the locking, *run*). Deleting an organisation also takes the user first, then the links, so no deadlock was found. A link requested during a reset can survive it, but goes to the same mailbox.
- **Abuse of verifying by reset.** It needs the link from the mailbox, a POST and a new password, so a mail scanner that only opens the link verifies nothing. The route that verifies by password proves no more than this (*read*).
- **What survives a takeover.** The name and company only. The stranger's password stops working (*run*). They could never sign in before, so they have no session or API key, and any older token would be refused (*read*).
- **The old verification link.** It only answers "already verified", for any password, and signs nobody in (*run* with the right password, otherwise *read*).
- **Login timing.** Unknown, unverified and verified addresses each cost one comparison at the same strength; all stored passwords use cost 10. A refusal for too many attempts comes before the lookup, for every address (*read*; one comparison for known and unknown *run*).
- **Login guard.** A reset still forgets the addresses known before and gives the owner a fresh allowance. It runs only after the transaction succeeded (*run*, tests; the order *read*).
- **Logs.** The reset route now logs only the error's name and code, no token or address (*read*).
- **At deploy.** Reset links from the hour before stop working, and the user must ask for a new one. Old plain-text rows can't be used as links any more: a stored value sent as a link is refused (*run*).
- **Frontend text.** Correct, on the page and in the API's message (*read*).

## Checks
All 272 auth-service tests pass and it typechecks (*run*). Removing the check on the claimed link, the cancelling or the verifying each made a test fail (*run*). The frontend, one changed text, was only read. No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
The change is safe to merge. After a reset, the user's other links are dead, the address is verified, and a stranger who signed up with it is locked out. The one thing worth adding is a small test for the order of the two database steps, because that order prevents deadlocks and nothing guards it now.

## After the review (main session)
1. A test now checks the order. 2. The welcome email after a reset holds neither the name nor the company.
