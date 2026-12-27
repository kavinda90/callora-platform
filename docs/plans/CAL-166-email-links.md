# CAL-166: links in operator emails, and a payment email that goes out once

## Acceptance criteria
1. An email sent through `POST /api/platform/emails/send` links only to our own app (`TENANT_APP_ORIGIN`); anything else answers 400 and nothing is sent.
2. The audit row holds the paths of the links, without what follows "?", which can be a token.
3. The payment-failed email goes out only after its Stripe event is saved as handled, by the delivery that saved it.

## Plan
- platform-service: `lib/emailLinks.ts` walks the data of the email. Fields named as links must be links to the app; other text may not contain one.
- billing-service: `handlePaymentFailed` returns the sending of the email; the webhook runs it after `completeClaim`, which now says whether the claim was still ours.
- A process that stops between saving and sending loses this one email. The payment reminders still follow, and the app shows the unpaid invoice.
