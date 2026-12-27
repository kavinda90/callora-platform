# CAL-166 security review: operator emails link to our app only; the payment-failed email goes out once

Branch `cal-166-email-links`, commit dcd8df3 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** FAIL. The billing half is ready. The link check doesn't yet meet acceptance criterion 1.

*Run* means the tests of both services, the link check with the real templates, and changed copies in a temporary directory. *Read* means by reading only. No database or vendor was used.

## Findings

### 1. Medium: the link check is incomplete
`services/platform-service/src/lib/emailLinks.ts`. The check and the email templates don't agree in every case on what a link is (*run*). Only a signed-in platform operator can reach this route, and `main` has no check at all, so the branch makes nothing worse. The cases and the small fixes went to the main session and are left out here, because the repository is public.

### 2. Low: an email can also be lost without a crash
`services/billing-service/src/routes/billing.ts:535`. If the database saves the event but its answer is lost, we answer 500, and Stripe's next delivery finds the event done and sends nothing (*read*). The plan names only the crash. The payment reminders still follow.
*Fix:* name this case in the plan too. No code change needed.

## Answers
- **Audit row.** It holds paths only, without query or fragment. Our verify and reset links carry their token in the query, so it isn't stored (*run*, *read*). A token that an operator typed into a path would be stored; none of our own email links has one there.
- **Odd values.** `__proto__` keys, lists, deep and large data are checked and cause no error or delay (*run*).
- **`TENANT_APP_ORIGIN`.** Set for platform-service in `docker-compose.compact.yml` (production) and `docker-compose.tiny.yml`, not in `docker-compose.yml`. There the check falls back to `http://localhost:3000` and refuses other links, the safe side (*read*).
- **Webhook failures.** Handler or save fails: no email, 500, and the next delivery does the work. Claim taken over: only the new owner sends. Email service down: logged, 200, not sent again, as before. Crash after saving: this email is lost, as the plan says (*read*; the first two also *run*).
- **Other event types.** They return no email to send and run in the same order as before (*read*).
- **Tests.** Sending before saving, or ignoring the lost claim, each made a new test fail (*run*). The link tests don't cover finding 1.

## Checks
208 tests in `stripeEvents.test.ts` and 30 in `changeAudit.test.ts` pass, and both services typecheck (*run*). No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
The payment-failed email now goes out at most once, and the tests prove it. The rule that an operator's email may only link to our app still has gaps, though only for signed-in operators. They need a few small changes and tests before this item can be called done.

## After the review (main session)
All points are fixed, those left out above included, each with a test where code changed:
- The button of every email escapes its link itself, the coaching email prints numbers only, and `emailEscaping.test.ts` gives every template hostile values. The check refuses odd characters in a link.
- More forms of links in texts are refused, and links may only lead to plain pages of the app, not to its API. A bare company name such as `acme.io` stays allowed.
- The plan says when the email is lost.
- `docker-compose.yml` sets `TENANT_APP_ORIGIN` for platform-service.

## Second look
Commit eb0c26c, 2026-12-27. **Verdict:** PASS WITH NOTES. It can be merged.

- **Finding 1: fixed.** I found no way to get a clickable foreign link into a template through the check (*run*). Every button link is escaped once, no template prints a raw value into its HTML, and subjects are plain text (*run*, *read*). Every kind of link our services put in these emails passes the check (*run*).
- **Finding 2: fixed.** The plan names both ways the email can be lost.
- **`docker-compose.yml`:** `TENANT_APP_ORIGIN` is set for platform-service (*read*).

**Low, remaining:** the check on ordinary text (`services/platform-service/src/lib/emailLinks.ts:5`) recognises common forms of a link, not all. Such text is escaped, but a mail program may make it clickable by itself. The plan accepts this for bare names only. *Fix:* say in the plan that the text check is best effort.

All 2533 notification-service tests and the 30 in `changeAudit.test.ts` pass, and both services typecheck (*run*).

After the second look (main session): the plan says that the check of texts is a best effort. An older bug the reviewer found is fixed here too, with a test: in production the password reset link didn't lead to the app.
