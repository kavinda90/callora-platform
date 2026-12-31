# CAL-315 / CAL-085 security review: Pro's spending limit and the team's Monday report

**Verdict: PASS WITH NOTES.** No way was found to get a higher limit than the plan's, or none at all. The report goes only to an admin of the same customer, once a week. Four Low findings, none blocks the merge.

Branch `cal-315-pro-limits`, commit `2e3e5cd` (PR 230), reviewed 2026-12-30 against `origin/main` (`96841ad`). The amounts and the weekly email are decided (D-038) and not discussed here.

Run: type check and tests of billing- (946), campaign- (668), notification- (2,737) and platform-service (140), all pass; eight small changes to the code in a copy, to see whether the tests notice.

Not run: the root tests, a real database, Gemini, a real email, the web app. What isn't marked as run was read in the code.

## The spending limit

| Question | Result |
|---|---|
| Can -1 mean "unlimited" anywhere | No. Only `services/billing-service/src/spendCap.ts` compares with the stored value, and it replaces anything below 0 with the plan's standard. The customer's page and the notice get the resulting value |
| An operator's 0 | Stays 0 and stops everything, on every plan (tested) |
| Trial | Still $1.50 for its whole life, whatever the plan's standard; the smaller of the two counts (tested) |
| Overdue, suspended or cancelled Pro | The plan stays on the row, so the limit stays Pro's. But such a customer is blocked before calls and AI start, as before |
| Change of plan | Counts at the next check, in both directions. What was already spent stays counted. After a step down, a customer may already be over the smaller limit and is stopped (tested) |
| No subscription, unknown plan, Enterprise | The lower standard, $100 and $1,000 |
| Who can set it | Only a signed-in platform user, as before. Values under -1 are refused, and each change is written to the audit log in the same transaction |
| Admin page | Better than before: setting one limit no longer sets the other to 0 |
| Two checks at once | Unchanged: they wait for each other on the row, and the plan is read inside the same transaction |

## The Monday report

| Question | Result |
|---|---|
| Recipient | The first admin of the same organisation who hasn't left the team. A copy without the organisation condition fails the tests |
| Once a week | Yes. The digest has a fixed id per customer and week, and the email is claimed before it is sent. A second run neither pays nor sends again (tested) |
| Blocked or deleted customers | Left out at the start, and asked again before the analysis and before the email |
| Unsubscribed | Not sent. The week still counts as done, so it isn't paid for again |
| AI limit | Reserved and recorded per request, like the other digests. If it is used up, there is no report |
| Escaping | Name, headline, summary and insights are escaped, numbers are converted, and the new texts are fixed. `team` only chooses between them |

## Findings

### 1. Low: going back to the old version stops every customer without a limit of their own

`services/billing-service/src/spendCap.ts` (`STANDARD`)

The old code takes -1 literally, so every amount is over the limit. That is the safe direction, but all calls, AI and customers' emails stop.

*Scenario:* the new version is rolled back for another reason. Every customer whose row was created or set to -1 since then gets "spending limit reached".

*Fix:* one sentence in `docs/ops/DEPLOY_PROD.md`: before a rollback, replace -1 with 10000 and 100000.

### 2. Low: the customer's data export shows -1 as the spending limit

`services/crm-service/src/services/orgExport.ts` (`spendLimits`)

The export copies the stored row. The customer reads "dailyCapCents: -1", which looks like an error or like no limit.

*Fix:* leave both fields out when they are below 0, or export the values that apply.

### 3. Low: a customer with one user gets two nearly equal reports, and pays the AI twice

`services/campaign-service/src/workers/coachingDigestWorker.ts`

The first admin gets the team's report and, with leads assigned to them, also their own. With one person in the team, both are about the same calls. The test expects both emails. D-038 doesn't mention it.

*Fix:* leave out the personal one, or the team's, when all calls belong to that one person. Ask the owner which.

### 4. Low: two safeguards of the report have no test

`services/campaign-service/src/workers/coachingDigestWorker.ts`

All 668 tests still pass in a copy that sends the report to any first member instead of the first admin. They also pass without `if (refused) continue`, which skips the team's analysis after the AI limit refused a personal one.

*Scenario:* a later change drops the role, and a member receives the report meant for the admin.

*Fix:* a test with an older member next to a newer admin, and one that counts the limit checks after a refusal.

## Notes

- Members can already open the team's digest in the app (`services/campaign-service/src/routes/coaching.ts:27`). Until now one existed only if an admin made it; from now on there is one every week, with short quotes from colleagues' calls. If that isn't wanted, limit it to admins.
- The deploy note is right and needed: rows stored before this change keep $100 and $1,000, also for Pro, until somebody sets -1. It doesn't say how to recognise limits that an operator chose: the audit log has a `spend_cap_updated` entry for those.
- The admin page shows -1, but not which limit then applies to this customer. The text below the fields names the amounts, though they change if the settings for the standard limits are ever used.
- The setting for the standard limits is also multiplied by 1.5 for Pro. Keep that in mind when it is connected (CAL-199).

## Do the tests prove what they say?

For the limit, yes. Three times the standard for Pro, treating 0 as "standard", or storing a fixed amount instead of -1 each makes tests fail (run). For the report, sending twice, a wrong customer's admin and missing escaping are noticed; finding 4 names what isn't.

## Summary for the human

Pro customers now get the higher safety limit you approved, everyone else keeps theirs, and nobody can end up without a limit. The team's report goes out every Monday to the first admin of that customer only, not to blocked, deleted or unsubscribed ones. Two things to decide: whether a one-person company should really get two almost identical emails, and whether ordinary team members may read the team's report in the app. When this goes live, follow the deploy note, or existing Pro customers keep the old limit.

## After the review (main session)

1. Fixed: `DEPLOY_PROD.md` says what to run before going back to an older version, and how to find the limits that an operator chose.
2. Fixed: the export shows null instead of -1.
3. Filed as CAL-318 for the owner, together with who may read the team's report.
4. Fixed: tests for the first admin, and for no team report after a refusal.

Not rechecked by the reviewer.
