# CAL-310 security review: type-checked database calls and the team's coaching digest

**Verdict: PASS WITH NOTES.** No new weekly email or AI cost starts by itself, the type fixes change nothing at run time, and an outdated database client can't get into an image. The notes are low; finding 1 is a small fix and best made before merging.

Branch `cal-310-typed-queries`, commit 2f9f8d9 (PR 214), reviewed 2026-12-30 against its parent b2f7594.
Run: all tests of campaign-service (657), crm-service (410, 5 skipped), lead-service (295), notification-service (2,724), calling-service (1,812), analytics-service (17), platform-service (139) and the root tests (1,785), all pass. In a separate copy, since removed: `shared` built with and without generating the client, then type checks of all ten services, clean.
Not run: an image build, and anything with a real database.

## What was checked

| Question | Result |
|---|---|
| Tenant isolation of the upsert by ID | Good. The ID contains the organisation from the verified sign-in, and callers can't choose it. Two organisations can't get the same one |
| Who can make the team's digest | Admins only. For everyone else the request always means their own digest, whatever they send |
| Who can read it | Everyone in the organisation, as the route has always said. It can quote calls of colleagues, which every member can also read in the campaigns |
| Weekly job | `workers/index.ts` passes only the job, so `teamDigest` stays off. A test expects exactly one AI request and one email, both for the user's own digest |
| Made by hand | No email. Each time is checked against the AI limit and the spending limit first |
| `orgDeletion.ts` | The same condition as before, so the same claims stay |
| `missedCalls.ts`, `settings.ts`, `ghl.ts`, `minutes.ts`, `analytics.ts` | Types only |
| `emailAutomationWorker.ts` | A missing run already ended there |
| `/internal/scrape` | Its only caller always sends the campaign. Without one it used to fail while saving, after Google had been paid; now it is refused at once. The campaign must belong to the organisation |
| CI | The services are now checked against the real types. The new test in crm-service makes the type check fail if they are missing |

**The build.** All Dockerfiles that build `shared` generate the client in the same step, just before. The committed client is far behind (43 of 83 models), but it can't slip through: without generating, the build of `shared` stopped with errors and copied nothing. `.dockerignore` keeps a local `dist` out.

## Findings

### 1. Low: any moment is accepted as the start of the week
`services/campaign-service/src/routes/coaching.ts:57`, `services/campaign-service/src/services/coachingAnalyzer.ts:238`

"One digest a week" holds only if the same time is sent. Each other time, down to the millisecond and also in the future, makes a row of its own, even without calls. For people's own digests this was so before; now it is true for the team's as well.
*Scenario:* a member, also one who may only read, sends many different times. The list shows the 50 latest, so the admin sees only empty weeks and the real digests are gone from it. Times in a week with calls also cost AI usage each, up to the organisation's limits. Other customers aren't affected.
*Fix:* round to Monday 00:00 UTC in `generateDigest` or the route, and refuse weeks in the future. The page sends no time, so nothing changes there.

### 2. Low: before the weekly team digest is switched on
`services/campaign-service/src/workers/coachingDigestWorker.ts:207`

For people the job looks first whether this week's digest was already sent, and doesn't pay for it again. For the team that check is missing: a second run would write and pay for it again, though not send it twice.
*Fix:* add the same check, and note it in the backlog item CAL-085.

### 3. Low: the client is now in the images twice
`services/crm-service/Dockerfile:16`, `bundles/core/Dockerfile:51`

The build already puts it into `shared/dist`, but the Dockerfiles still copy it. In the service images it lands in a second folder inside the first; in the bundles it adds another layer. It is about 60 MB here, and harmless apart from the space on the server. Both copies come from the same build.
*Fix:* remove the extra copy in all service and bundle Dockerfiles, and check one image build.

## Do the tests prove what they say?

- **Type check:** yes. A misspelt model and a misspelt field must be errors.
- **Weekly job:** yes, see above. The tests for blocked and deleted customers now switch the team's digest on, so they still cover it.
- **Team's digest:** the test calls the function, not the route. Missing: an admin's request through the route, and that a member who asks for the team's gets their own.
- **Lead search without a campaign:** yes, refused and nothing asked.

## Recheck of CAL-304 (b2f7594, PR 213)

Both fixed. The task's contact and the lead's contact are both looked at, each only if the link belongs to the own organisation, and it is tested. The text on the page is now true: "A phone number of theirs can't be read, so it wasn't checked against do-not-call lists."

## Summary for the human

Mistakes in database calls are now noticed while building instead of in use. The button for the team's weekly coaching summary works and sends no email; AI usage is only spent when someone presses it. One small gap should be closed: someone in the team could fill the list with meaningless weeks. It only affects their own company.

## After the review (main session)

- **1:** fixed: any moment counts as its Monday 00:00 UTC, and a future week is refused. Tested.
- **2:** fixed: a team digest that was sent isn't made again. Tested. The weekly team digest itself stays off.
- **3:** CAL-311.
- Tests added: an admin's request for the team's digest through the route, and a member's, who gets their own.

Not rechecked by the reviewer.
