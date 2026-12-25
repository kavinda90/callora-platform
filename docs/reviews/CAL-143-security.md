# CAL-143 and CAL-136 — security review

Branch `cal-143-payment-emails` (13f308a) vs `origin/main`. Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-143-payment-emails.md`. Approval: D-014.

**Verdict:** PASS WITH NOTES

The email goes to an admin of the right organisation, and the new address on `io` starts no other email today. It does switch on one other thing, which D-014 doesn't mention: call results reach the outreach sequences (finding 1). That only stops contacts and can't happen in production yet, so it doesn't block, but Kavinda should know.
No off-limits file is changed, and there is no migration or new dependency.

## Verified by running
All in copies outside the worktree, with fake keys, a stand-in for Stripe and a local stand-in for the mail server.

| Check | Result |
|---|---|
| Tests of billing, notification and calling, and the root tests; type checks of the three services | 594, 1254, 366 and 1153 pass; clean |
| Real webhook handler on the fake database: repeated, simultaneous and failing events, other subscriptions, several admins | Questions 1 and 5, findings 2 and 3 |
| The built `io` bundle, without a database, posting to its own `/internal` routes | The email reaches the mail server. With `INTERNAL_SERVICE_TOKEN` set: 401, finding 5 |
| 27 changes that break the code or the compose files | 16 caught, 11 not: finding 6 |

## Answers to the questions
**1. Recipient and number.**
- **Right organisation** (*run*). It is found by the Stripe customer stored for it. Members and other organisations' admins got nothing. With several admins, one gets it: the first the database returns, in no fixed order.
- **Suspended, cancelled, being deleted, paid** (*run*). No email. The status is read again after the requests to Stripe, and notification-service checks the deletion mark once more. What remains is a change in the moment between that check and the send.
- **Repeated events** (*run*). The same event three times: one email. Twice at once: one email, and the other delivery gets 409. One exception: finding 3.
- **Per invoice.** One email per failed attempt, with no limit of our own: 9 events gave 9 emails (*run*). Stripe's retry settings decide how many there are. As far as I know, a declined card on Stripe's payment page also counts as an attempt; I couldn't check that here. This matches D-014 and criterion 1.

**2. The exemption.**
- **Who gets in.** `/internal/send-email` has no login of its own; only the Docker network protects it. The edge bundle doesn't pass `/internal` on (*read*), and `/api/email/../../internal/send-email` gave 404 on `io` (*run*). Customers' webhooks can't reach it either, because they must use https (*read*). CAL-082 covers the missing login.
- **Unlimited email.** The exemption adds nothing for a caller, who could already skip the allowance by leaving out `organizationId`.
- **Own text.** Limited to the name, the amount and the link: finding 4.

**3. Injection.** No HTML gets through: name, amount and link are escaped in both emails. Billing builds the link from its own configuration. The scheme of the link isn't checked: finding 4.

**4. What the new address switches on.** I searched all code in the `io` bundle, including `shared`. Three places read the variable:

| Place | Before | Now |
|---|---|---|
| `billing-service/src/routes/billing.ts:57` | Skipped with a warning | The approved email. It is the only caller |
| `billing-service/src/workers/dunningWorker.ts:14` | Tried a host that doesn't exist | Would be sent. Nothing in the code creates its rows (CAL-111), so nothing goes out |
| `calling-service/src/routes/webhook.ts:353` | Tried a host that doesn't exist | **Works: finding 1** |

Notification-service doesn't read it. No cold email, campaign, automation or call is started by it.

**5. A failing email.** It can't make the webhook fail: with the mail call throwing, the answer was 200 and the event was done (*run*). That attempt's email is then lost, with only a log line. The webhook does wait for the mail server. If Stripe gives up first and sends the event again, it gets 409 or "done", not a second email.

**6. The wording.** True, by reading.
- **Paused.** Campaigns, calls and emails to leads are all refused for an overdue organisation. A call in progress still ends normally.
- **Invoice visible.** The link and the normal login both lead to the blocked screen, which lists open invoices of the same Stripe customer. Every admin may see and pay them.
- **Several organisations.** Not possible: a user belongs to exactly one.
- **Left out.** After 14 days without another failed attempt, the trial job sets the organisation to cancelled (`campaign-service/src/workers/trialExpiryWorker.ts`). It can then no longer pay in the app. The email doesn't mention that limit.

**7. Tests.** Finding 6.

## Findings
**1. Low: call results now reach the outreach sequences, which D-014 doesn't cover.** `docker-compose.compact.yml:152`, `docker-compose.tiny.yml:127`, `services/calling-service/src/routes/webhook.ts:339-359`.
After an outreach call, calling-service reports the result to notification-service. Until now that went nowhere in production. Now a "booked" or "not interested" result stops the sequence for that person and "booked" raises the counter (`outreachInternal.ts:55-75`, *read*). It starts nothing, and stopping after "not interested" is what the law wants.
It can't happen yet (*read*): Vapi's webhook is refused at the edge (CAL-088), and `io` has no `CALLING_SERVICE_URL`, so outreach calls aren't dialled there.
Two older faults will then show:
- "Not interested" counts as "booked", because the first pattern also finds "interested" (pattern *run*). With `stopOnCallBooked` off, that person stays in the sequence.
- The result `OTHER` is refused with 400 (*run*), and nobody logs it.

Fix: tell Kavinda and add it to the plan. Add to CAL-088: "check 'not interested' before 'booked', and accept `OTHER`".

**2. Low: a second subscription's invoice does cause an email when the organisation is already overdue.** `services/billing-service/src/routes/billing.ts:698-711`.
*Run:* organisation `PAST_DUE`, failed invoice of another subscription: one email. Criterion 3 says none. The invoice is listed on the blocked screen, but paying it doesn't lift the block, although the email says "paused until the invoice is paid".
Fix: return before the email when `ofStored` is false, with a test. Or change criterion 3.

**3. Low: one failed database write after the email sends it twice.** `billing.ts:457-471`.
*Run:* saving the event as done failed once. The answer was 500, and Stripe's next delivery sent a second email. A crash at that point does the same after 10 minutes (*read*). Criterion 1 says a redelivered event sends none.
It is rare, and a second copy does little harm. Accept it and correct the criterion, or remember the email per event.

**4. Low: an operator can send a payment email with any link to any address.** `services/notification-service/src/emails/paymentFailed.ts:15`, `emails/dunning.ts:95`, `services/platform-service/src/routes/emails.ts:81`.
*Run* against `/internal/send-email`: links to `https://evil.test/pay` and `javascript:alert(1)` were both sent as the button. The platform route passes `data` on unchecked for every platform user, not only super admins, and audits the template and address but not the link (*read*). A stolen operator login could thus send convincing "payment overdue" mail from our address. `dunning`, `passwordReset` and others allowed this before; this branch adds one more template.
Fix: in payment emails accept only links that start with our `APP_URL`. Backlog: the same for the other templates.

**5. Low: the link or the send can break through configuration.**
- `billing.ts:30` uses `APP_URL`, which billing doesn't have in `docker-compose.tiny.yml` or `docker-compose.yml`. The link would be `http://localhost:3000/billing`. In `tiny`, `io` has no mail server set either, so nothing goes out there today. The production file, `compact`, is right. Fix: fall back to `TENANT_APP_ORIGIN`, as lines 95 and 129 do.
- If `INTERNAL_SERVICE_TOKEN` is ever set on `io`, this email gets 401 (*run*), because calling-service's check covers all of `/internal` in that bundle and `sendNotification` sends no token. No compose file sets it today. Fix: send the header, as `billing.ts:776` does. It belongs with CAL-082.

**6. Low: Eleven of my 27 changes passed all tests.**

| Change that no test noticed | Matters? |
|---|---|
| A failed send throws, so the webhook answers 500 and Stripe repeats the event | Yes: question 5 |
| Members get the email, not only admins | Yes: question 1 |
| Billing leaves out `organizationId` | Yes: the second deletion check is skipped |
| The link points to another page | Yes |
| `weeklyCoaching` or `qualifiedLead` also ignores the allowance (2 changes) | Yes: beyond D-014 |
| Link not escaped, in either email, or amount not escaped (3 changes) | A little |
| Compose names a wrong port for `io` | Yes: no email, only a log line |
| The whole error is logged, not only its name | A little |

The caught ones include the status, the deletion mark, both "already paid" checks, the exemption itself, the missing template and the missing address on `io`.
Fix: in `stripeEvents.test.ts` check the whole body of the request and one failing send, with a member seeded before the admin. In `orgBlocked.test.ts` check that every other template is metered.

## Not checked
- Real Stripe behaviour: how often it retries, and what a declined card on its page sends.
- Rows in a production `DunningState` table. If old ones exist, their reminders would now go out. Check that it is empty before the deploy.
- The screens in a browser, and the real Docker images. I built and started the `io` bundle with Node.

I edited no code in the worktree. The copies are deleted. `git status` shows the same generated Prisma files as before, plus this review.

## Summary for the human
A customer whose payment fails now gets an email with a link to pay, and it goes to the right person: not to suspended, cancelled or deleted customers, and not for paid invoices. They get one for every failed attempt Stripe reports. The new setting starts no other email. It does let the results of outreach calls through once those calls work, which only stops further contact; you haven't approved that yet, so please confirm it. Before the merge I recommend two small changes: no email for a second subscription's invoice, and the missing tests. The rest can go to the backlog.

## After the review (main session, 2026-12-25)
- **1:** starts no call, email or charge, and can't happen in production before CAL-088. Told Kavinda. The two older faults are CAL-165.
- **2: fixed.** An invoice of another subscription returns early.
- **5: fixed.** The link uses `TENANT_APP_ORIGIN`, as checkout does; the request sends the internal token when it is set; `docker-compose.tiny.yml` has `APP_URL`.
- **6: tests added** for the recipient, organisation, link, token, a failing email service, the metered templates and the compose addresses.
- **3 and 4:** CAL-166. The check for old `DunningState` rows is on CAL-030.
