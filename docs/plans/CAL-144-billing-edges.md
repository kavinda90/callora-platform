# CAL-144: who is overdue, and what an overdue customer sees

## Acceptance criteria
1. A failed invoice that belongs to no subscription changes no status and sends no email. Our code creates none; only somebody at Stripe can. A failed invoice of the customer's subscription works as before.
2. When settings give no answer (such as a 500), the deletion check does, and the organisation is overdue or suspended, the blocked screen appears, not a dashboard of errors. The API refused already.
3. A half-deleted organisation is never shown as overdue: the stored status is used only when the deletion check says that there is no deletion.

## Decided against
- A portal configuration id from the environment (review finding 4). Whether plans can be switched is set at Stripe either way; the setting is on the go-live list in `docs/ops/DEPLOY_PROD.md`.
- A blocked screen under 429: the status request is refused then, too. The next page load shows it.
