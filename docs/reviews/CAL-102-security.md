# CAL-102 security review: campaign page keeps trying, daily cost report is saved

Branch `cal-102-campaign-page`, commit 3392407 against `cal-004-raw-sql` (also covers CAL-231). Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged. Finding 1 needs a product decision before go-live.

*Run* means the tests, typecheck or lint. *Read* means by reading only. No vendor and no database was used.

## Findings

### 1. Medium: customers will see what Callora pays Vapi
`services/campaign-service/src/workers/costRollupWorker.ts:86` now saves the rows that were refused before. `services/campaign-service/src/routes/analytics.ts:18` and `:29` give them to any signed-in user of the organisation, and `frontend/src/app/(dashboard)/analytics-pro/page.tsx:65-66` and `:107-108` show them as "Vapi spend" and per call group. The figure is the vendor's cost, not the customer's price. Next to an invoice it shows our margin. The routes and page are older than this branch, but until now had few or no rows. *Read.*
*Fix:* decide whether customers may see it. If not, leave `vapiCostCents` out of both answers and remove those columns.

### 2. Low: two runs at the same time can count calls twice
`services/campaign-service/src/workers/costRollupWorker.ts:85-86`. Both runs can find no row and both create one. The unique index doesn't stop this when a part of the key is null, because PostgreSQL treats nulls as different. The daily totals then add both rows, and later runs update both. With a full key the second create fails instead, and the rest of that organisation is skipped in that run. *Read.* It needs overlapping runs, such as a stalled job that is started again; one after the other is safe (*run*, with a mocked database).
*Fix:* put the two statements in a transaction that first takes `pg_advisory_xact_lock` on the organisation and day.

### 3. Low: no pause between tries gets longer while the API is down
`frontend/src/app/(dashboard)/campaigns/[id]/page.tsx:45` and `frontend/src/components/campaign-refresh.tsx:17`. Each visible tab asks again every 15 seconds without end, also after a lasting 500. One request may itself wait 15 seconds (`frontend/src/lib/api.ts:25`) and the layout makes others before it, so with an API that hangs, tries may overlap. *Read*, load not measured. Hidden tabs don't ask. One tab makes about 28 API calls a minute, of 120 allowed per user.
*Fix:* give the error page its own slower interval, for example 60 seconds.

### 4. Low: the toast is missed if the campaign ends during an outage
`frontend/src/components/campaign-refresh.tsx:37`. The error page and the normal page each mount their own refresher, so after an outage it starts with `COMPLETED` and says nothing. Only the message is lost; the page shows the right status. *Read.*
*Fix:* none needed.

## Answers
- **`ApiError.status`.** Only the campaign page reads it. `explained.ts` still returns only the explanation, and `platformApi.ts` leaves the status empty. The error page shows fixed text; the error itself goes only to the server log, as before (*read*).
- **Login ended.** The redirect to the login page passes through, because `unstable_rethrow` comes first (*read*).
- **Blocked organisation.** The layout is drawn again at each refresh and replaces the page with the blocked or closed screen, so the refresher stops (*read*).
- **404.** Another customer's campaign and one that doesn't exist both give 404 and "not found", so nothing is revealed (*read*).
- **Toast.** React's strict mode runs the effect twice with the same status, so no toast appears on a visit (*read*).
- **Organisation scope.** Update and create both take the organisation from the job's own list, never from input. The SQL returns null, not undefined, for an empty part, so no condition drops out of the update (*read*).
- **What starts now.** Nothing: no call, email, AI use or charge reads these rows. The margin job reads the calls themselves. The team digest, which could start AI use and email, is unchanged (*read*).

## Checks
The new test and the raw SQL guard (8) pass. campaign-service and the frontend typecheck. Lint finds two old `any` errors in the changed frontend files, none new (*run*). I didn't run the full test suite. No off-limits file, migration, dependency, secret or personal data in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
The change is safe to merge. It keeps customers apart and starts nothing that costs money. Its one real effect is that the Analytics Pro page fills with figures it could hardly show before, including what we pay Vapi: decide before go-live whether customers should see that. The other notes are small.

## After the review (main session)
1. The two answers and the page no longer hold vendor costs or tokens, with a test; CAL-232 checks the call records of other answers. 2. Fixed with a lock per organisation.
3. The error page tries once a minute. 4. Left.
