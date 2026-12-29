# CAL-268: every address the website calls exists

## Problem
A contact's page never showed a history: the website asked for a route that crm-service doesn't have. A comparison of all addresses found 17 more like it.

## What changes
- **History:** `GET /api/contacts/:id/timeline` in crm-service: calls, notes, finished tasks, new deals and marketing emails that were sent, the latest 50. Leads found by Callora aren't linked to a contact, so leads of the same customer with the same phone number count too. If it can't be loaded, the page says so instead of "No activity yet".
- **Admin pages:** Revenue metrics and "Quota credit" call the routes that exist.
- **Removed, because nothing was ever behind them:**
  - bulk buttons in the lists of contacts (delete), leads (qualify, disqualify, delete) and deals (move)
  - "Pay Now" on the "Payment issues" page; its other button opens Stripe's portal, where an open invoice can be paid
  - the auto-recharge settings and "Recent transactions" on the billing page, which always said "No transactions yet"
  - "Billing mode" on the admin's customer page, which also asked for a customer's own vendor keys. Vendor keys are Callora's own.
  - actions that no page used
- **Test:** `tests/website-addresses.test.ts` reads every API call in the website and looks for its method and path in the gateway and the services. An address that it can't read fails the test.

## Left
- CAL-279: the bulk buttons as real features; two sign-in methods the website prepares for but auth-service doesn't have.
- A phone number stored in another format than the lead's doesn't match. Changes of a deal's stage aren't recorded, so the history can't show them.

No migration. Deploy crm-service (core) before the frontend.
