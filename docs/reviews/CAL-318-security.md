# CAL-318 security review: the team's coaching report is for admins, one report for a one-person company

**Verdict: PASS WITH NOTES.** Members can no longer open the team's report by any route found, and a one-person company gets one report. The notes are a wrong button label and two small gaps in the tests.

Branch `cal-318-team-report`, commit `ec26b4f` (PR #231, draft), reviewed 2026-12-30 against `origin/cal-315-pro-limits`. Commit `20d233d` (fixes after the CAL-315 review) was looked at too.

Run: build of `shared`, type check and build of campaign-service, tests of campaign-service (672 pass) and crm-service (413 pass, 5 skipped), the campaign isolation check on a throwaway database (passes), six one-line changes in a scratch copy to see whether tests notice.
Not run: root tests, the frontend, the whole Monday job against a real database.

## What was checked

| Question | Result |
|---|---|
| Does the list show a member the team's report? | No. A member gets only rows with their own user ID, within their own company |
| Can a member open it by its ID? | No, 403. Another company's report is still "not found" |
| Can a member get it through `POST /generate`? | No. For anyone but an admin the target is always the caller, whatever the request says. The answer holds only an ID and a status |
| Does the data export show it? | Only to admins: the export route requires that role |
| Other routes or pages | The coaching pages use only the three routes above. No other route or public API was found that reads the reports |
| A demoted admin | Their sessions end when the role changes, so an old token doesn't keep the access |
| Are removed people counted? | No. The shared client leaves them out of the count. Confirmed on a real database: one active and one removed user count as 1 |
| A person who is alone after others left | Counts as a one-person company and gets the team's report, which holds all calls, also those of leads assigned to the people who left |
| A one-person company whose only user isn't an admin | Can't arise in the app: the last admin can't be demoted, and nobody can remove themselves (`team.ts`). If it were made by hand in the database, nobody would get a report, though one would be made |
| Is the personal report skipped before the AI is paid? | Yes, nothing is made or reserved for it |
| Tenant isolation | The new count and both reads use the company of the job or of the verified session |

## Findings

### 1. Low: members see a button for the team's report that makes their own

`frontend/src/app/(dashboard)/coaching/GenerateButton.tsx:28`, shown to everyone by `coaching/page.tsx:41`

The button says "Generate now (org-wide)". For a member the service makes their personal report instead. That is safe, and was so before, but now the label names something members may not see.

*Scenario:* a member presses it, reads "Status: READY" and looks for a team report that never appears.

*Fix:* show members "Generate my report", or show the button to admins only. Correct the comment at the top of `routes/coaching.ts` too: it still says that members see the company-wide report.

### 2. Low: two parts of the count aren't covered by tests

`services/campaign-service/src/workers/coachingDigestWorker.ts:173`

- If the company is dropped from the count, all 138 tests in the two coaching test files still pass. Every customer would then get personal reports again, also one-person companies. No data would leak.
- The test for a one-person company deletes the colleague's row. In the app a removed person's row stays and is marked. The test database doesn't leave out marked rows, so the case "alone after others left" isn't tested. It works today because of the shared client.

*Fix:* add a second customer to the one-person test. Add a check of the count with a removed user to a real-database check.

## Notes

- "One-person" means one account. An admin whose only colleague has made no calls still gets two similar emails. This follows the decision as written.
- The fixes in `20d233d` are right: the rollback note replaces only limits below 0, the export shows no number where the plan's standard applies and still shows a chosen 0, and the two missing tests are there.

## Do the tests prove what they say?

Mostly. Bringing back the old list, the old check on a single report, or the personal report for a one-person company each makes a test fail. So does letting a member choose the team's report in `/generate`. The colleague added to the existing fixtures keeps the old tests meaningful and doesn't weaken them. The gaps are in finding 2.

## Summary for the human

This change does what was decided. Only admins can see the team's coaching report, in the list, by a direct link and in the data export. A company with one person gets one report on Mondays, and the AI is not paid for a second one. People who have been removed are not counted. Nothing here blocks the merge once the automatic checks have finished. It would be good to fix the button that offers members a team report they can't see.

## After the review (main session)

1. Fixed: members see "Generate my report", and the comment in the route is right again.
2. Fixed: the test for a one-person company has another customer's user too. That a removed person isn't counted has no automatic test; the reviewer confirmed it on a real database.

Not rechecked by the reviewer.
