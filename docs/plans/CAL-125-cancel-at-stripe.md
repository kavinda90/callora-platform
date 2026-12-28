# CAL-125, part 2: a closed customer isn't charged any more (D-025)

The daily job closes customers who are overdue for 14 days, but their Stripe subscription went on. Stripe could still collect, from someone who was locked out.

- **Stripe first, then the account.** The job in campaign-service asks billing-service to cancel, and closes the account only when billing says that nothing is left that can charge. If anything fails, the account stays overdue, the customer can still pay, and the job tries again the next day.
- **Someone who has paid isn't closed.** Billing reads the subscriptions at Stripe before it cancels. If one is paid, it takes over that state, as the lost event would have. If a first payment is still open, the job waits a day.
- **Billing checks for itself** that the customer is overdue for 14 days, so a wrong request can't cancel a paying customer.
- Each cancellation writes one audit row, and Stripe keeps a comment on the subscription.
- A customer who pays at Stripe but still can't get in, for example with a subscription made by hand, is reported to an operator instead.
- A stored subscription that Stripe doesn't know stops the closing: with a wrong key, everyone would look finished.

By default Stripe stops collecting the customer's open invoices when a subscription is cancelled. They stay open, so the debt isn't forgiven.

## Known limits
- A payment that arrives between the read and the cancellation, a moment later, is kept by Stripe while the subscription ends. An operator sees it as a paid invoice on a closed account.
- A bank debit still on its way counts as unpaid. Callora takes cards only.
- A returning customer needs a new subscription (CAL-076, CAL-108).

No migration. No new email, and no charge.
