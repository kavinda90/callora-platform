# CAL-195 and CAL-197 security review: refusals that say why, limits that count

Branch `cal-197-campaign-limit`, commit 3413ed1 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged.

*Run* means tests or a small loopback server, also in a temporary copy with single lines changed. *Read* means by reading only. No vendor or database was used.

## Findings

### 1. Low: no test covers the line that puts the explanation to use
With `refusalText(...)` taken out of `frontend/src/lib/api.ts:113`, every behaviour test in the two new files still passes (*run*). They test the text function alone, and `demo-poll` replaces `lib/api` with a mock. CAL-195 could stop working unnoticed.
*Fix:* one test of `fetchWithAuth` against a loopback server that answers 429 `RATE_LIMITED`, expecting the `explanation` on the error, and that the API's own text wins.

### 2. Low: after a refused repeat, the demo page forgets the call's id
`frontend/src/app/(dashboard)/demo/page.tsx:299-325`. If a start got lost and wasn't found for a minute, the next press sends the same id. If that press now gets a 429, it counts as "refused" and the press after it has a new id. Before, the page kept following the old id. A second call would need the first request to arrive more than a minute late, and the server also answers with a call to that number that is still running (`services/calling-service/src/routes/demo.ts:200-204`). *Read.*
*Fix:* none needed for the merge. If wanted, keep the id when the start is refused with 429.

## Answers
- **Callers of `explained()`.** All were read. Each page shows the text as an error or in its message place; none takes it for success or repeats by itself. The admin's call uses `platformFetch`, which this branch doesn't change.
- **After work has started.** No. These answers come from limiters, the session check and the email allowance, all before the work. The quota and spend cap answers use other words and are left alone (*read*).
- **Following a demo call.** A 429 makes the page ask again; without the new lines the test fails (*run*). A 402 ends the following, as before: calling-service already explained it itself.
- **What the text tells.** Only the signed-in user's own organisation status, which the blocked screen shows to every member already (*read*).
- **`exact`.** Every form of the path that reached "new campaign" was counted, also with extra slashes, capitals and a query; the others got 404 (*run*, 12 forms, the installed Express). Without `exact`, or with the old name, a test fails (*run*).
- **Production without this limit.** The claim holds: creating a campaign only writes a row. Starts and lead searches reserve from the spend cap, and so does each real call; the plan's limits are checked too (*read*). The limit of 120 requests a minute per user stays.

## Checks
13 tests in the two new files and 11 in api-gateway pass (*run*). The frontend's packages aren't installed in this worktree, so its typecheck proves nothing here. No off-limits file, migration, dependency or secret in the diff.

## Summary for the human
Customers now read why they were refused, and no page mistakes the text for success or tells them something false. The gateway's limits per organisation now count, in the development stack only, and production doesn't need them for cost. The notes are one missing test and one very unlikely case on the demo page.

## After the review (main session)
- **1.** `tests/api-refusal.test.ts` tests `fetchWithAuth` against a local server: the standard text is given, and the API's own text wins.
- **2.** Left as it is: it needs a request that arrives more than a minute late, and the server still answers with the call that is running.
