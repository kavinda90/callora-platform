# CAL-232 security review: what a call costs Callora is shown to no customer

Branch `cal-232-hide-call-costs`, commit dcb49a8 against `cal-235-topup-refund`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. No customer route found returns the price of a call, its parts or its token counts any more. The data export still holds a monthly AI token total (finding 1), and the new test misses one of the patterns this branch removes (finding 2). Fix both before merge; both are small.

*Run* means the tests or a small script on copies of the code. *Read* means by reading only.

## Findings

### 1. Low: the export still returns the monthly AI tokens and a call spend column
`services/crm-service/src/routes/privacy.ts:76` reads whole `UsageRecord` rows, and `:116` puts them in the export as `usage`.
- `aiTokens` is filled today. It is the month's total for all AI features, including reading call transcripts. It isn't per call and holds no price, but no customer page shows it.
- `vapiSpendCents` is 0 today, because nothing writes it. Once CAL-132 records usage in it, the export would show the month's call spend without any change here.

*Fix:* `select` only `periodStart`, `periodEnd`, `callsMade`, `leadsScraped`, `placesScraped` and `emailsSent`, with a line in `privacyExport.test.ts`. If `aiTokens` should stay because the plan limits it, write that in the plan; leave out `vapiSpendCents` either way.

### 2. Medium: the test accepts a whole call row when another model's columns are named inside it
`tests/call-costs.test.ts:37` looks for `select:` anywhere in the read. A read of whole calls that includes a lead with `select` therefore passes. *Run:* the check finds nothing in the old `services/analytics-service/src/routes/stats.ts`, which read whole call rows this way. The old `demo.ts` history has the same shape; that file was only caught through other lines.

Also not caught (*run*, on one-line samples):
- `calls` given as a variable or in shorthand;
- the row that `update`, `create` or `upsert` returns;
- raw SQL with `SELECT *` or an unquoted, unprefixed `cost`;
- whole rows of `CampaignCostRollup` and `TenantMarginSnapshot`.

Not looked at (*read*): `src/services`, `src/lib` and workers, except `orgExport.ts`, and every `routes/internal.ts`. A helper there that returns a whole call to a route goes unseen.

*What happens:* someone adds such a read to a customer route later, the test stays green, and the costs go out again.
*Fix:* accept `select` only at the top level of the read's own arguments, and treat any `calls:` value other than `{ select … }` or a filter as a finding. Require `select` for the two cost models too. Add the old `stats.ts` pattern as a sample. For helpers, extend the file list to `src/services` and `src/lib` with a short list of allowed internal reads.

### 3. Low, older: a number's monthly cost goes to the customer
`services/calling-service/src/routes/callConfig.ts:558`, `:578` and `:673` return whole `LocalPresenceNumber` rows with `monthlyCostCents`. Today it is only the default of 200 or what the customer sent, not a vendor's price, and no page shows it. If CAL-228 stores the real rental price there, it goes out.
*Fix:* leave the column out of the answers and the input, or make it a condition of CAL-228.

### 4. Low: the public docs still promise a cost
`docs/public/concepts.mdx:38-39`, `docs/public/calling/overview.mdx:25` and `docs/public/sandbox-mode.mdx:15,44` say that a call carries its cost and mention a cost dashboard.
*Fix:* remove those words.

## Answers to the questions

**1. Other ways out** (*read*). None found beyond findings 1 and 3.
- `/api/analytics-pro/cost` and `/cost/daily` return counts only, despite their names (CAL-231).
- `CampaignCostRollup` and `TenantMarginSnapshot`: their cost columns are read only by platform-service, behind the platform login. `OrgVapiNumber.monthlyCostCents` is returned by no customer route.
- The operator routes for the email pool also need the platform login. A customer's token is signed with another secret.
- The public API names its columns and has no calls. Webhooks to customers carry email events only. The GoHighLevel note holds status, length, summary and transcript. The live progress message and the qualified-lead email hold no cost.
- AI refusals in customer routes are fixed sentences without token counts.
- Spend cap figures: each call adds a fixed estimate (50 cents by default), reserved before the call. Nothing corrects it to the real price, so the figures don't reveal it.
- `vapiCallId` is still returned. Without Callora's key it gives no access to the vendor's record.

**2. Fields the pages need** (*read*): nothing is lost. Follow-ups and campaign details use `summary`; call details use `id`, `summary`, `transcript`, `duration` and `status`; the demo history uses those plus `createdAt` and the lead; the activity list uses `status`, `createdAt` and the lead. The demo result still has the `vapiCallId` and `createdAt` that it needs to look up a lost report.

**3. Tenant scoping** is unchanged in every query of the diff; only the columns changed. The export keeps its paging and still includes soft-deleted calls. The new average in `/api/analytics` is filtered by the organisation from the login.

**4. Operators** still see costs on the unit economics page. The columns are still written by `callResult.ts`, also for an organisation being deleted, and still read by both daily reports. None of those files changed.

**5. The test:** see finding 2. It does catch `calls: true`, a direct read without any `select`, and cost columns named in the usual ways. It also fails when a new `CallLog` column is on neither list, which is its strongest part.

No auth, webhook, compliance, spend cap or off-limits file is in the diff.

## Checked
*Run:* `tests/call-costs.test.ts` (4), the demo call tests (112), the export tests (18), all tests of campaign-service (535), lead-service (263) and analytics-service (16); typecheck of these five services. All pass.

## Not checked
- The frontend's typecheck, lint and pages in a browser; its changes were only read.
- A real database, real vendors or a real export file.
- The answer of `/api/analytics` by a test: analytics-service has none for it.
- Stripe's own invoices and portal, and what existing exports or cached pages already hold.
- The rest of the stack below this branch.

## Summary for the human
Customers no longer see what a call cost Callora on any page or in any answer I could find, and operators still do. Two small things should be fixed before merging: the data export still lists the month's AI token total and an empty call spend column, and the new safety test would miss one of the very patterns this change removes. The rest is cleanup: the public docs still mention a cost, and a number's monthly cost column should be hidden before real prices are stored in it. Deploy `core`, `io` and the frontend together, as the plan says.

## After the review (main session)
1. Fixed: the export names the columns of the usage records, without tokens and spend.
2. Fixed: only a `select` at the read's own level counts, writes and three more tables are covered, and whole call rows read outside customer routes are listed by file. Not covered: a filter or `include` built in a variable elsewhere.
3. Fixed: the number routes leave the cost out, and customers can't set it.
4. Fixed in the public docs.
Added: a test of the new `/api/analytics` answer.
