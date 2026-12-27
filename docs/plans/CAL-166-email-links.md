# CAL-166: links in operator emails, and a payment email that goes out once

## Acceptance criteria
1. An email sent through `POST /api/platform/emails/send` links only to our own app (`TENANT_APP_ORIGIN`); anything else answers 400 and nothing is sent.
2. The audit row holds the paths of the links, without what follows "?", which can be a token.
3. The payment-failed email goes out only after its Stripe event is saved as handled, by the delivery that saved it.
4. The password reset link leads to the app in production too (`TENANT_APP_ORIGIN`; `edge` has no `APP_URL`).

## Plan
- platform-service: `lib/emailLinks.ts` walks the data of the email. Fields named as links must be links to a plain page of the app, not to its API; other text may not hold a link. A bare name such as `acme.io` is allowed, because companies are called that. The check of texts is a best effort: they are escaped, so they are never links in our own HTML.
- notification-service: the button of every email escapes its link itself, and the coaching email prints numbers only.
- billing-service: `handlePaymentFailed` returns the sending of the email; the webhook runs it after `completeClaim`, which now says whether the claim was still ours.
- The email goes out at most once. A process that stops between saving and sending loses it, and so does a save whose answer is lost. The payment reminders still follow, and the app shows the unpaid invoice.
