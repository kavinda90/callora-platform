# CAL-143 and CAL-136 — Payment emails reach the customer

Approved in D-014.

## Why
- Billing asked for the template `paymentFailed`, which didn't exist (400).
- In production it didn't even ask: the `io` bundle had no `NOTIFICATION_SERVICE_URL`.
- Reminders (`dunning`) were skipped, with a 200, once the monthly email allowance was used up.

## Criteria
1. After `invoice.payment_failed`, an admin of an organisation that is now `PAST_DUE` gets one email per failed attempt Stripe reports. A redelivered event sends none.
2. None goes to a suspended or cancelled organisation, to one being deleted, or for an invoice paid meanwhile.
3. None goes out for an invoice of a second subscription: it doesn't block the account, so the app has no screen to pay it on (CAL-108).
4. `paymentFailed` and `dunning` neither need nor use the email allowance. Other templates are metered as before.
5. The customer's name can't add HTML to either email.
6. A test fails when a service asks for a template that doesn't exist. Known exception: `org_suspended_anomaly` (CAL-138).

## Not included
Dunning itself doesn't start (CAL-111), so its reminders still aren't sent; only the failed-payment email is.

## Log
- 2026-12-25 main session: built, with tests.
