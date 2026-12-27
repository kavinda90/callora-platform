# CAL-228: phone numbers from Callora's Twilio account

Approved in D-023 (1): one Twilio account, owned by Callora. **No number is bought until Kavinda has seen the prices and said yes.** `NUMBER_PURCHASES_ENABLED` in `services/calling-service/src/lib/numberPurchases.ts` is `false`; it is a constant, so only a reviewed change turns buying on.

Vapi's own numbers only receive calls ([Vapi](https://docs.vapi.ai/free-telephony)). So: buy at Twilio, import into Vapi.

## How it works

- **Buy** (`provisionDedicated`): under a database lock for the customer, look for a number with our name for this customer at Twilio, buy one if there is none, look for it in Vapi, import it if it isn't there, then save the number, the customer's own columns and an audit row together. After a failure or crash, the next try goes on with the same number (also CAL-118: three Stripe events, one number).
- The Vapi key and the Twilio settings are checked before anything is bought.
- Local US or Canadian numbers only, able to call, without an address requirement. The area code comes from the signup, else from the customer's leads. An area that is sold out: any number in that country. Canadian and Singaporean leads are called from this number.
- **Release:** out of Vapi, back to Twilio, then saved. Also finds a number that was bought but never saved. A number renamed at Twilio is reported as an error, not as released.
- **Pool:** same steps; a replaced number is bought first and the old one given back after.
- Checkout asks through the queue (`/internal/numbers/provision`), which tries again. The old direct route is gone.
- Job ids no longer contain `:`, which the queue refuses (CAL-037 part 8).
- Admin page: a Twilio group with account SID, API key SID and API key secret. The key pair is also given to Vapi, which places the calls.

No migration.

## Before buying is turned on

1. Kavinda's yes to the prices.
2. A Twilio account with a **standard API key**, entered on the admin page. Trial accounts can only call verified numbers.
3. In the Twilio Console, allow calls to the US, Canada and Singapore only, and set a usage alert.
4. One number bought, imported, used for a call and released by hand with the real accounts. Nothing here has met the real Twilio or Vapi.
5. CAL-107 (order of the onboarding steps), and CAL-199 (`CALLING_SERVICE_URL` for `edge` and `io`).
6. Decide what a number costs the customer: today nothing is charged for it.

## Tests

`numberProvisioner.test.ts`: each vendor request fails, before and after the vendor did it; three requests at once; release and pool. `orgBlocked`, `orgClosedOther`: blocked and deleted customers buy nothing.
