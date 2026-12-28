# CAL-125, part 1: nobody is locked out right after paying

The daily job reads which customers are overdue for 14 days, then closes them one by one. A payment that arrived in between was overwritten: the customer had paid, was locked out, and their phone number would be given back 30 days later (CAL-246).

- **Closing** changes the subscription and the organisation in one transaction, only while the organisation is still overdue for 14 days. Otherwise nothing is changed. The order is the same as in billing-service's sync, so the two can't block each other.
- **An expired trial** only becomes overdue if it is still a trial.
- No migration, no new email, call or charge.

Not here: Stripe's subscription goes on after our job closes the customer. Cancelling it there needs Kavinda's decision.
