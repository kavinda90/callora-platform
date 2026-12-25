# CAL-145 — security review

Branch `cal-145-signup-abuse` (5634535) vs `origin/main`. Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-145-signup-abuse.md`

**Verdict:** FAIL

The new hourly limits on sign-ups and account emails can be avoided: `/api/auth//register`, with one extra slash, isn't counted (finding 1), and neither is a sign-up whose connection is closed early (finding 2). So acceptance criterion 5 isn't met. A stranger's text also still reaches an unverified address through the trial reminders (finding 3). The branch is better than `main`, which has none of these limits in `edge`, and nothing in it makes `main` worse. The fixes for 1 and 2 are a few lines, and I tried them.

No off-limits file is changed. No migration, no new dependency.

## Findings from this change
**1. High: an extra slash avoids the sign-up and account email limits.** `bundles/edge/src/index.ts:238-240`.
The limiters match the full path, but the auth app matches `/api/auth` and then the rest, which also accepts `/api/auth//register`.
*Run* against the real `edge` and auth routes: 12 of 12 sign-ups from one address got 201. All 14 requests to `//forgot-password` and `//resend-verification` got 200, counted only by the general limit of 200 in 15 minutes. That allows about 800 sign-ups an hour from one address instead of 5.
Fix: put the limiters on an `express.Router()` mounted at `/api/auth`, so they match as the auth app does. *Run:* the 6th sign-up then gets 429, on this path too. The standalone gateway has the same pattern (`services/api-gateway/src/index.ts:221-223`, *read*).

**2. High: closing the connection early makes a sign-up free.** `bundles/edge/src/index.ts:103` (`skipFailedRequests`).
`express-rate-limit` 8.4.1 takes the count back when the connection closes before the answer. The account is still created and the email still sent.
*Run* with 12 ms of simulated database time: 30 aborted sign-ups gave 30 accounts and no 429, and the next one still had 4 left. Without that delay most aborts were counted, so a quick local test can miss this. That Caddy passes the abort on is from my knowledge of Caddy, not run.
Fix: drop `skipFailedRequests` and give the place back yourself on `finish` when the status is 400 or higher. *Run:* 30 aborted sign-ups then gave 5 accounts.

**3. Medium: trial reminders send the typed name to unverified addresses.** `services/campaign-service/src/workers/trialExpiryWorker.ts:49-68` (*read*).
The daily job mails the organisation's admin 7 days and 1 day before the trial ends, with `name` in the heading, and never checks `emailVerified`. Someone who signs up with a victim's address reaches them twice with up to 80 characters of their own text. The code is older, but it breaks this item's purpose.
Fix: only mail admins with `emailVerified: true`.

**4. Medium: the limit per person counts accounts, not mailboxes.** `services/auth-service/src/lib/emailBudget.ts:15`, `routes/auth.ts:143`.
- Email addresses are stored as typed, and `victim@`, `Victim@` and `vIctim@` become separate accounts. *Run:* 4 spellings from 4 addresses sent 24 emails to one mailbox within the hour.
- The email at sign-up isn't counted, so even one account gets 6, not 5.

Fix: count by the lower-cased address, and count the sign-up email. Storing addresses in lower case is a separate item (below).

**5. Low: a limited customer gets the wrong message.**
- Login (`frontend/src/lib/auth.ts:80-120`): a 429 shows "Invalid email or password".
- Resend (`frontend/src/app/actions/auth.ts:90-100`): the answer's status is ignored, so a 429 shows "Verification email sent".
- Forgotten password: "Something went wrong".

This matters more now that these limits apply to our own pages.

**6. Low: the two settings can't be changed in production.** `docker-compose.compact.yml` doesn't pass `SIGNUP_IP_LIMIT` or `FORGOT_IP_LIMIT` to `edge`, so raising a limit for a large office needs a code or compose change.

**7. Low: tests.** See question 8.

## Answers
**1. A stranger's text.** Verification, resend and password reset are clean (*run*). Trial reminders aren't: finding 3.
- **Welcome email:** it holds the typed name and company. It goes out after someone opens the link, and that can be the victim or a mail scanner that runs JavaScript, because the page verifies on load (`verify-email-client.tsx:37`). Names can't hold `://` or `www.`, but "Booking.com" passes. The plan accepts this.
- **Accounts from before this change:** their names were never checked, so a link in one can still appear in the welcome email.
- **Other templates** (coaching digest, qualified lead, payment reminders): they need campaign or billing activity, which needs a verified login (*read*).
- **Changes of name or email, team invites:** no route changes a user's name or email, and no invite email exists (*read*).

**2. The visitor's address.** A visitor can't choose or remove it.
- **Caddy** overwrites `X-Forwarded-For` on all three routes to our apps (*read*). `edge` uses only the last entry (*run*).
- **Next.js 16.1.0** keeps an existing header and fills in the socket's address only when there is none (`base-server.js:554`, *read and run*).
- **`headers()`** doesn't throw where it is used. *Run* in the real frontend (development mode): login through NextAuth, admin login, forgotten password, reset, verification and public resend all passed the address on. NextAuth calls `headers()` itself in the same request. For sign-up and the 2FA step I only read the code.
- **Using up someone else's limit** needs the same public address or IPv6 /56 block.
- **To check on the server:** if the domain has an IPv6 (AAAA) record but Docker's network has no IPv6, Docker can show those visitors to Caddy as a private address, and `edge` then skips every login and sign-up limit. I couldn't check this here.

**3. Real customers.**
- **Sign-up, 5 an hour:** the likeliest problem. A training session, an office or a mobile network behind one address gets blocked at the sixth sign-up. Five failing sign-ups in progress also block a sixth person for that moment (*run*).
- **Login, 200 in 15 minutes for each address:** enough for an office, tighter for a large mobile network. Verification and password reset count towards it too.
- **IPv6:** counted per /56 block, usually one household or site (*run*).
- **Server-side calls:** none is limited by mistake. Calls without the header come from a private address and are skipped. Single sign-on (`lib/auth.ts:146`) doesn't pass the address on, so it stays unlimited, as before.

**4. The sign-up limit** (*run*). One after another: five 201, then 429. 20 at once: exactly five 201. Capitals, a final slash, a query and a full URL are all counted. `//register` isn't: finding 1. Ten other spellings gave 404.

**5. Five emails an hour.**
- **Blocking a reset:** practically no. A stranger who uses up the five has sent the owner five reset links, and each works for an hour, at least until the count starts again. For an unverified account, five verification emails do block a reset for up to an hour.
- **What the answers show:** the text is the same. The time isn't: a known address waits for the email service, an unknown one doesn't. That is older. New is that a known address at its limit answers fast, like an unknown one, which hides slightly more. Sign-up still says "User exists", as before.

**6. The welcome email.**
- **Once only:** yes. Three simultaneous requests, one of them GET, gave one email (*run*). A used link gives 400.
- **Old links** still work. An account that signed up before this change and verifies after it gets the welcome email a second time. Nothing is lost.
- **Failure:** if the email service is down at that moment, the welcome email is never sent.

**7. Memory.** No practical problem. The map holds one small entry for each existing user who asked in the last hour, and old ones are removed when a new one is added. The limiters hold one entry per address or /56 block for at most two windows (*read*).

**8. Tests.** I broke 36 conditions one at a time: 20 were noticed, these 16 weren't.
- **`edge` and gateway:** successful sign-ups not counted at all; private addresses no longer skipped by the sign-up limiter or by the account email limiter; the gateway's new resend limit removed.
- **Input:** U+2028/2029 allowed in names; the 254-character limit on addresses.
- **Emails:** the reset email never holds a name, even for verified users; the `count === 1` check for the welcome email; welcome email awaited; verification email awaited; resend also mails verified users; the template shows a typed name again.
- **Budget:** window of 30 minutes instead of an hour; old entries never removed.
- **Frontend:** `clientIpHeader()` returns nothing, or reads the wrong header. The test only counts how often the call appears in the source.

The most important gap: no test makes a successful sign-up through `edge`, so the limit of five itself is unproven. Three test files (`blocked-org-guard`, `crash-guard`, `no-kept-vendor-keys`) failed or partly failed in my copy because it had no git history or lock file, so they may notice some of these.

## What I ran
All in a copy outside the worktree, with fake keys and no outside requests.
- Tests of auth-service (221), notification-service (1,187), api-gateway (5) and `rate-limits.test.ts` (110): all pass. Type checks of the three services: clean.
- My own requests against the real `edge` and auth routes, with an in-memory database and a stand-in for the email service.
- The real frontend in development mode against a stand-in API.
- The fixes for findings 1 and 2: `rate-limits.test.ts` still passes with them.

Not run: Caddy, Docker, Postgres, a production build, the trial job.

## Suggested backlog entries (older problems)
- **Medium:** store and look up email addresses in lower case (`services/auth-service/src/routes/auth.ts:99`, `:164`, `:328`). Today one mailbox can have several accounts, and a customer who types a capital can't log in. Needs a check for existing duplicates.
- **Medium:** someone can sign up with a victim's address and a password of their own. If the victim opens the link, the stranger has a verified account under that address. Ask for the password, or a new one, when verifying.
- **Low:** verify only after a button press, so mail scanners can't do it (`verify-email-client.tsx:37`).
- **Low:** a password reset leaves the user's other reset links valid (`routes/auth.ts:379-388`).
- **Low:** the time taken by forgotten password, resend and login shows whether an address exists.
- **Check before go-live:** the IPv6 question under answer 2.

## Summary for the human
The main idea works: the sign-up, resend and password reset emails no longer carry a stranger's text, the visitor's address can't be faked, and login still works. But the new limit of five sign-ups an hour can be avoided with an extra slash in the address or by hanging up early, and the trial reminder still sends the typed name to people who never confirmed their address. I recommend fixing findings 1 to 3 before the merge, with a test that makes six successful sign-ups through `edge`. Finding 4 is small and fits in the same round. Also decide whether five sign-ups an hour is enough for an office or a training session behind one address.

## After the review (main session, 2026-12-25)
All findings are fixed, each with a test unless noted.
1. The limits sit on a router at `/api/auth`, in `edge` and in the gateway. `//register` is counted.
2. No `skipFailedRequests`. A place is given back only when a refusal was fully answered.
3. Trial reminders go only to verified admins.
4. The email limit counts the mailbox: lower case, without a `+tag`. The email at sign-up counts too.
5. Login, admin login, resend and forgotten password say that there were too many requests (typechecked, not seen in a browser).
6. `SIGNUP_IP_LIMIT` and `FORGOT_IP_LIMIT` are in both compose files. The sign-up default is now 10 an hour.
7. Real sign-ups go through `edge` in `tests/rate-limits.test.ts`. They fail with the old limiter and without the router. The recording database there lost its records when an app was loaded again, so older checks for "no database read" could not fail; they can now, and pass.

Older problems: CAL-160 to CAL-162. The IPv6 check is on CAL-030.
