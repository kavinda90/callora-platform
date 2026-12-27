# CAL-232: what a call costs Callora is shown to no customer

Approved in D-023 (3). Whole call rows, with the vendor's price, its parts and token counts, went out in the campaign and lead answers, the demo history and the data export. The Analytics and demo pages showed the cost on purpose.

- `CUSTOMER_CALL_FIELDS` in `shared/src/calls.ts` names the columns of a call that a customer may get. Campaigns, leads, demo and the export select only these, so the cost isn't even read.
- `/api/analytics` returns no cost any more, only the average call duration. The page loses "Total Spend", "This Month", "Cost / Qualified Lead", both cost charts and the table's cost column. The demo page loses "Cost".
- The export leaves out `aiTokens` and `vapiSpendCents` of the usage records. Local numbers no longer come with `monthlyCostCents`, and customers can't set it.
- The public docs no longer promise a cost per call.
- Kept: costs stay stored and visible to operators; customers still see their plan, usage, credit and spend caps.
- `tests/call-costs.test.ts` fails when a customer route or the export reads whole rows of calls or usage, or a cost column, when whole call rows are read in a new place elsewhere, when a page shows one, and when a new column of `CallLog` isn't put on one of the two lists.

No migration. Deploy `core`, `io` and the frontend together: an old Analytics page can't read the new answer.
