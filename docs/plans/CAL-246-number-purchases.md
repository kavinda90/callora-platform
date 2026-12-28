# CAL-246: no phone number is paid for twice, or forgotten

Follows the security review of CAL-228 (findings 2, 3, 5, 6, 8, 9, 11 and the recheck). **Buying stays off** (`NUMBER_PURCHASES_ENABLED`).

## What changes

- **Purchases are saved** (`NumberPurchase`) before Twilio is asked, with the Twilio account, and closed once the number is given back. If the result of a purchase is unknown and Twilio's list doesn't show it, nothing is bought or released for ten minutes; the queue's last try comes after that. If Twilio refuses a purchase, the next try needn't wait.
- **Found by Twilio's own id**, not by digits. A number that was sold again to someone else stays with them. One renamed by hand is still given back, unless it now has another customer's name: that is reported.
- **Another Twilio account:** a release of a number bought in the old account fails with an error, and the number stays marked as ours.
- **Two numbers with one name** are reported; a release gives both back.
- **Pool:** adding a number first goes on with an interrupted purchase, one at a time.
- **Blocked or deleted during a purchase:** the retry gives the number back.
- **Every day at 05:30 UTC** a job releases the numbers of deleted customers, also those without a subscription, and unfinished purchases of blocked customers. Other unfinished purchases are reported in the log.
- **Cancelled customers** (D-024): the daily job notes the date when it sees that the subscription has ended (`releaseAfter`, 30 days later). Someone who comes back keeps the number, and the date is forgotten. After 30 days it is given back. An overdue customer, or one suspended with a running subscription, keeps it.
- **Moved by hand:** a number that another customer or pool row uses isn't taken out of Vapi.
- **Late lists:** the same daily job reads Twilio's list and reports each of our numbers that no open purchase knows. It gives none of them back.
- **A release checks the customer first:** a number in use only goes if the customer is deleted, or was cancelled 30 days ago.
- "Rotate" answers 409 while buying is off; adding a pool number answers 409 while another purchase is undecided.
- The queue does one job at a time, because a purchase needs two database connections.

## Migration `20261227000000_number_purchases`

Adds a table, one empty column and four indexes. It changes no existing data. The indexes on `EmailLog` (CAL-056) and `CallLog` (CAL-225) block writes to those tables while they are built, which is short while the tables are small. Run it before the new code starts.

## Not in this change

- Nobody tells a cancelled customer in advance that their number will go.
- The real Twilio and Vapi were never asked. How late Twilio's list can be isn't known; ten minutes is my choice.
