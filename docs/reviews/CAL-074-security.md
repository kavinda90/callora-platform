# CAL-074 security review: the mail server's settings from the admin page

Branch `cal-074-vendor-keys`, commit 31d82e0 against `cal-242-secret-strength`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. No new way to send an email twice, and no setting, password or address is logged or returned. Correct the plan (finding 1) and check the saved settings before the deploy.

*Run* means tests, a small script against a fake mail server on this computer, or tests in a temporary copy with lines changed. *Read* means by reading only.

## Findings

### 1. Medium: the plan's list of what changes in production is incomplete
`docs/plans/CAL-074-mail-server-settings.md:9`. (*read*)
- **More emails can start** than verification, password, payment and welcome: the trial reminder (`trialExpiryWorker.ts`), the qualified-lead email (`callCompletedWorker.ts`), the weekly coaching summary (`coachingDigestWorker.ts`), emails an operator sends from the admin pages (platform `routes/emails.ts`), and campaign test sends (`routes/emailMarketing.ts:568`). Test sends work while campaigns are off, carry the customer's own text, and use up quota and spend cap. They go only to confirmed users of the same organisation.
- **Saved settings now win over `.env`**. If `.env` already works, an old or wrong value on the admin page, which had no effect until now, takes over at the deploy. A saved value that can't be decrypted stops all these emails; it doesn't fall back to `.env`.

*What happens:* password and verification emails stop, or leave from another address, right after a deploy that was expected to change nothing.
*Fix:* complete the list, and add a step before the deploy: look at the five SMTP settings on the admin page, correct or remove old ones, and send one test email afterwards.

### 2. Low: half-filled settings are mixed with those in `.env`
`services/notification-service/src/lib/mailServer.ts:28-35`; the fallback in `shared/src/secrets/db.ts` works per setting. (*read*)
*What happens:* an admin saves only a new host. The login from `.env` is then offered to that new server. The same happens for up to a minute while settings are saved one by one, because each is cached separately. A user without a password means no login at all, without a warning.
*Fix:* if the host comes from the admin page, take the other settings from there too, or save the five together. At least warn when only one of user and password is set.

### 3. Low: a port out of range counts as "may have been sent"
`mailServer.ts:38-39`, `lib/emailClaim.ts:209`. The admin page accepts any text as port (`platform-service/src/routes/secrets.ts`, `putSchema`). (*run*)
- Text such as `abc` or `465x` silently becomes 587 without direct TLS.
- `99999` fails before any connection is made, but with the code `ECONNECTION`, which `outcomeOf` reads as unknown. Our own emails then answer 502 "may have been sent", a test send keeps its spend reservation, and a weekly summary isn't tried again.

Automations are safe: `verify()` fails first, before the claim. The code did this before with a port from `.env`; the admin page makes the mistake easier.
*Fix:* in `mailServer()`, throw `MailSettingsError` unless the port is a whole number from 1 to 65535. Check it when saving too.

### 4. Low: an unusable sender address passes `verify()`
`mailServer.ts:46`. (*run*) With a sender that has a name but no address, Nodemailer sends an empty sender to the server. `verify()` doesn't look at the sender, so it isn't noticed before the claim.
*What happens:* if the server refuses with a 5xx answer, `outcomeOf` says refused for good, and every automation run that reaches an email ends as FAILED. Automations are off today.
*Fix:* check for one valid address in `mailServer()` and throw `MailSettingsError` otherwise.

### 5. Low: the guards don't find a key read from the environment inside a function
`tests/no-kept-vendor-keys.test.ts`. (*run*) With `process.env[name]` in place of `getServiceSecret` in `mailServer.ts`, both guards pass; only `mailServer.test.ts` fails. The backlog item asked for a test that finds new cases.
*Fix:* also fail on any read of a vendor key from `process.env` in `services/*/src`, with `VAPI_WEBHOOK_SECRET` as the listed exception. Lines 154-159 also have comments that no longer fit: a `CAL-074` that lists nothing, and one about a class that is gone.

### 6. Low: "it is tried again" isn't true for every email
`docs/plans/CAL-074-mail-server-settings.md:6`. (*read*) Automations try up to 12 times and then end as FAILED. For our own emails the caller gets a 500; verification, password and dunning emails aren't tried again by the code that asks for them. The weekly summary gives its claim back. This is as before for other failures.
*Fix:* correct the sentence.

## The seven questions

1. **Sent twice or marked wrongly:** no new case, apart from finding 3. For automations the order is earlier attempt, settings, `verify()`, spend cap, claim, send (`lib/email.ts:208-261`). The same connection settings and sender are used for `verify()` and the send, so a change in between can't mix them. Settings that can't be read end before the cap and the claim: nothing is reserved or claimed. With settings and `verify()` moved behind the claim, six existing tests fail (*run*; I stopped after the first failures).
2. **Logs and answers:** no leak found. `MailSettingsError` has a fixed text and no cause. Nodemailer's errors are logged only through `describeVendorError` (name, code, SMTP number), and its own logger is off. Only a super-admin can save or delete a setting, with an audit row, and only a super-admin sees host, port and sender; user and password are never returned. The host may be an internal address and isn't checked, but the server's answer never reaches the browser beyond success or failure. The real power is that whoever sets the host receives password links; that is acceptable for a super-admin who already manages all vendor keys. As before, TLS isn't demanded on port 587: if a server doesn't offer it, the login goes unencrypted. Consider `requireTLS` for hosts that aren't local.
3. **Changed, half-filled or non-numeric settings:** a change counts for the next email after at most 60 seconds, and an email under way keeps its old settings. For the rest see findings 2 and 3.
4. **Connections:** the old code had no pool, so it opened a new connection for each email too. 20 automation-style emails made 40 connections, two each as before, and none stayed open (*run*). Settings are cached for 60 seconds and logged at most once per 10 minutes for each setting and result. The read isn't inside the 12-second limit, which matters only when the database hangs.
5. **Production:** see finding 1. The switches stay in charge: campaigns and automations are constants set to `false`, cold email needs `COLD_EMAIL_SENDING_ENABLED` to be exactly `true`, which the compact stack doesn't pass, and cold email and outreach use Resend, not this mail server.
6. **Other vendor keys from the environment:** only `VAPI_WEBHOOK_SECRET` (`calling-service/src/routes/webhook.ts:22`), on purpose and described in the deploy guide. The admin page still offers it, although saving it has no effect; say so there. The `STRIPE_METER_*` price IDs are also read from the environment (`billing-service/src/services/stripe.ts:321-324`) while the admin page offers three of them; they aren't secrets. `INTERNAL_SERVICE_TOKEN` and our signing secrets aren't vendor keys.
7. **Tests when the change is undone** (*run*): with the old `lib/email.ts`, both root guards, `sendGuard.test.ts` and `mailServer.test.ts` fail. A kept connection fails the key guard and `mailServer.test.ts`. Without the new line in `outcomeOf`, two tests fail. Reading the environment inside a function: see finding 5. No test covers unreadable settings for an automation: without `sendCheck` around `mailServer()` all tests still pass, but the result there is the same.

Unchanged, all 2,652 tests of notification-service, its type check and the 62 tests of the two guards pass.

## Not checked
- What is saved on the production admin page or in any `.env`. I read neither.
- A real mail server, a real database or Redis, and the built `io` container.
- The full test suite of the other services, and the parts of the stack below this branch.
- How other SMTP servers answer an empty sender.

## Summary for the human
The change does what it should: a new mail password on the admin page works within a minute, and nothing can be sent twice because of it. Before the deploy, look at the SMTP settings saved on the admin page, because from then on they win over `.env`, and more kinds of email can start than the plan says. Cold email, campaigns and automations stay off. The other findings are small and concern mistakes when filling in the settings; checking port and sender in one place would solve most of them.

## After the review (main session)
1. The plan lists every email that can start, and the deploy guide says what to check before and after.
2. Not changed in code: only a super-admin can save these settings. The guide says to save all five or none.
3. and 4. A port or sender that can't be right is refused before a connection, as certainly not sent.
5. A new test fails when a hidden key from the admin page's list is read from the environment, inside a function too. The comments are corrected.
6. The plan says what is tried again and what isn't.
