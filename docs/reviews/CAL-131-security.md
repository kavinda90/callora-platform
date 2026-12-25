# CAL-131 — security review (PR 1)

Branch `cal-131-prospect-email` (d6c2ba3) vs `origin/main`. Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-131-prospect-email.md`, criteria 1 to 4 and 9.

**Verdict:** PASS WITH NOTES

The hole is real and it is closed. On the old code, one tool call could send any text to any address from our own address. On this branch the tool contacts nobody, and the route accepts only its seven template names.
The change introduces one Low finding, a gap in the tests. The review also found two older Medium problems to fix before go-live: **the payment-failed email has never been sent** (finding 2), and **anyone can use sign-up to mail their own text to any address** (finding 3).

## Verified by running
All with fake keys, a fake database and fake SMTP. Changes to code were made only in a copy outside the repository.

| Check | Result |
|---|---|
| Suites on the branch | calling 361, notification 995, root guard 22: all pass |
| Typecheck of both services | Clean |
| The tool for `ACTIVE`, `TRIAL` and the three blocked statuses; no address on the lead; deleted; demo; unknown call; arguments `null`, `5` and broken JSON | Always refused, no request, no usage. One event row, except none for deleted, demo and unknown call |
| 20 odd template values at the route | All 400, nothing sent |
| Old route, same values | `constructor` sent the caller's subject and HTML; `toString` sent an empty email; `["passwordReset"]` was accepted; `__proto__` and others never answered |
| New tests on the old code | 5 of 6 tool tests and 5 of 7 template tests fail, as they should |
| The tool posts to the email route again | Tool tests and guard fail |
| HTML in the text fields of all seven templates | Escaped in six, not in `dunning`: finding 4 |

## Answers to the questions
**1. Other ways to choose the recipient or content.** I read every place that sends mail. No other call tool sends an email directly.

| Way | Result |
|---|---|
| `book_meeting` | Yes: the address (CAL-139), and also the text. `name` becomes the invite's title and `notes` its body (`callTools.ts:361-363`). Add the text to CAL-139 |
| `log_fact` | Sends nothing, but overwrites the contact's address: finding 5 |
| Other tools, Vapi webhook, transcripts | No. Unknown tool names do nothing. A qualified call mails only the customer, with escaped text |
| Customer's prompt or script | It can make the assistant promise an email, not send one |
| Sign-up | Yes, by anyone: finding 3 |
| Campaign test send | Yes, by a signed-in customer (CAL-054, PR 3) |
| Operator send | Yes, by design, with an audit row |

**2. The template check.** It can't be passed: the value must be a string and one of the object's own names. A `__proto__` key in the request body doesn't help either. For `data`, the remaining callers build every link themselves. Raw HTML gets through only in `dunning` (finding 4).

**3. The event row.** `argsJson` is what it was: the model's arguments, unfiltered, so they can hold an address or a link. `resultJson` now holds a fixed sentence; before, it repeated the address. `errorMessage` no longer holds the route's answer. A deleted organisation gets no row, as before. Rows from before a deletion are kept until CAL-121, which covers this table.

**4. Required mail.** Password, verification, welcome, trial, digest, qualified-lead and dunning names all exist and are accepted. No name that worked before is refused now. Two callers use a name that never existed: `org_suspended_anomaly` (CAL-138) and `paymentFailed` (finding 2).

**5. Tests and guard.** Removing the old tests was right, since they expected an email to be sent. Some cases went with them: finding 1.
The guard still tells the truth. Its rule leaves out requests to our own services, and the one request left in `callTools.ts` goes to crm-service. What follows from it is covered by the entries for `ghlClient.ts` and `calendarSync.ts`. Its known blind spots are in CAL-137. The new list has one more: it names files, so a second email in a listed file isn't noticed.

## Finding from this change
**1. Low: criteria 1 and 3 are only partly tested.** `services/calling-service/src/__tests__/followupEmail.test.ts:40-59`.
The tests use one `ACTIVE` organisation whose lead has an address. The spec also asks for `TRIAL`, a blocked organisation, a lead without an address, and a demo call. The removed rows in `orgBlocked.test.ts` and `orgClosedWebhook.test.ts` covered the blocked, demo and failed-lookup cases. *Run:* all but the failed lookup behave correctly today, so this only matters if someone changes the tool later.
Fix: add those cases to the new file.

## Older findings, with suggested backlog entries
**2. Medium, before go-live: the payment-failed email is never sent.** `services/billing-service/src/routes/billing.ts:602` asks for the template `paymentFailed`, which isn't one of the names in `services/notification-service/src/routes/send.ts`. *Run:* the route answers 400, on the old code too. Billing's own tests fake the route, so they pass.
The reminders don't make up for it, because dunning never starts (CAL-111). A customer whose payment fails is locked out and hears nothing from us. The plan lists this email as sent and says it goes out "as today" (criterion 7), which PR 2 should correct.
Entry: "The payment-failed email is never sent: `billing.ts:602` uses a template that doesn't exist. Use `dunning` with `DUNNING_DAY_0_FAILED`, whose text promises a retry in 3 days, so check it against CAL-111. Add a test that every caller's template name exists. With CAL-138 and CAL-136. needs-approval: yes, it starts an email. bug, backend-dev."

**3. Medium, before go-live: sign-up sends a stranger's text to any address.** `services/auth-service/src/routes/auth.ts:71-76` and `:129-145`.
Registration needs no proof of the address, and `name` and `orgName` have no length limit or content check. It mails the address twice. *Run, templates only:* the name "you won. Claim at https://evil.test/claim" gives the subject "Welcome to Callora, you won. Claim at https://evil.test/claim". HTML is escaped, but many mail programs turn a plain address into a link.
*Read:* the limit of 5 sign-ups an hour per IP exists only in the standalone gateway. The production `edge` bundle allows 200 auth requests per 15 minutes (`bundles/edge/src/index.ts:92-99`, `:223`). The sign-up risk check with captcha (`signupRisk.ts:142`) isn't called from anywhere. This could also harm the reputation of the address our password email comes from.
Entry: "Sign-up can be used to send spam from our address. Send the welcome email only after the address is verified, limit names to about 80 characters without links, and put the sign-up limit and the captcha check into `edge`. security, backend-dev."

**4. Low: the payment reminder doesn't escape the name.** `services/notification-service/src/emails/dunning.ts:38`, `:76`, `:83`. *Run:* HTML in `name` arrives as HTML. The name is the customer admin's own, and dunning doesn't run yet, so today only an operator send reaches it.
Entry: "Escape `name` and `amountFormatted` in `dunning.ts`, and the link in `ctaButton`. Before CAL-111. security, backend-dev."

**5. Low: a person on the phone can change a contact's email address.** `services/calling-service/src/services/callTools.ts:562`. The value isn't checked as an address, replaces the one on file, which isn't kept. *Read:* no email follows by itself, but a customer who later adds that contact to a cold sequence mails the new address (`coldEmailSequences.ts:306-316`). It could belong to someone else.
Entry: "`log_fact` with `email`: accept only a valid address, keep the one on file and store the new one as a note for the customer to confirm. Decide with CAL-139. compliance, backend-dev."

Already filed, and seen again: CAL-054, CAL-082 (the internal route has no login), CAL-111, CAL-121, CAL-137, CAL-138, CAL-139.

## Not checked
- Real SMTP, Vapi, Google, Outlook, GoHighLevel and Postgres.
- The sign-up route itself and the suites of the other services: read only, as the task set.
- What an assistant says after the refusal. While CAL-139 is open, `book_meeting` still tells it that a confirmation will be emailed.

## Summary for the human
This is safe to merge. It only stops email: the call assistant can no longer send any, and our internal email route can no longer be tricked into sending free text. No email that worked before is lost.
Two older problems came up that customers or strangers would notice. A customer whose payment fails gets no email about it, and anyone can use our sign-up form to send their own message to any address from Callora. Fix both before go-live.

## After the review (main session)
- **Finding 1: fixed.** Tests added for trial and blocked organisations, a lead without an address and a failed organisation lookup. The demo call is covered by the existing demo tests of `resolveContext`.
- **Finding 2:** CAL-143 (filed with CAL-071); the plan is corrected. **Finding 3:** CAL-145, before go-live. **Finding 4:** noted on CAL-111. **Finding 5:** CAL-146.
