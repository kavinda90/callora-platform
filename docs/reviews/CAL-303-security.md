# CAL-303 security review: the monthly limits named where a plan is chosen (part)

**Verdict: PASS WITH NOTES.** The figures are read as the limits themselves are, and the answer gives away nothing private. One medium finding is older than this branch: with the standard spending limit, a Pro customer can't use everything that the page now lists. The job `Image — core` failed in CI and has to be green before merging.

Branch `cal-303-plan-limits`, commit `89523f1` (PR 222), reviewed 2026-12-30 against `origin/main`.

Run: billing (942 pass), root tests (1,848); build of `shared`; type check of billing. Frontend type check and lint passed in CI.
Not run: the panels in a browser, and any request to Stripe. When last looked at, the backend, migration and restart jobs in CI were still pending.

## What was checked

| Figure | What enforces it | Same? |
|---|---|---|
| Calls | `chargeInTx` for every call: `maxCallsPerMonth ?? monthlyCallQuota`. Campaigns also check `monthlyCallQuota` alone. | Yes. The two differ only if `maxCallsPerMonth` is set, which neither the plan seed nor the admin route can do. |
| Call minutes | `assertMinutesLeft`, from the same `PLAN_CALL_MINUTES` | Yes. A call that is running may go past the limit. |
| Leads | `monthlyLeadQuota` | Yes |
| Lead searches | `maxPlacesPerMonth`, 20 for each search | Yes. For a limit that is no multiple of 20, one search more is allowed than shown. |
| AI tokens | `maxGeminiTokensPerMonth` | Yes |
| People | `seatLimit`, open invitations included | Yes |

| Question | Result |
|---|---|
| Null and 0 | Null is unlimited where the limit is enforced and in the text. 0 is shown as 0 and refuses. Call and lead limits can't be null in the database. |
| Private data in the answer | None. `stripePriceId` is read on the server, but both answers name their fields one by one. No cost to Callora is included. The email limit is in the answer; it is the customer's own and is no secret. |
| Who can ask | Unchanged: admins of the organisation, by its login, with a rate limit. |
| The panel for changing plans | The buttons, the preview, the confirmation and the scheduled and cancelled states are unchanged. Only the layout and the lists are new. |
| Deploying | The old page can't read the new answer, nor the new page the old one. Services and frontend are deployed together, so this lasts moments at most. |
| Off-limits files, secrets | Not touched |

## Findings

### 1. Medium, not new: Pro's limits can't all be used with the standard spending limit

`services/billing-service/src/spendCap.ts:36`, `services/calling-service/src/services/vapi.ts:261`, shown by `frontend/src/lib/plan-limits.ts:13`

Each call takes 50 cents from the spending limit, which is $1,000 a month unless an operator changes it. The 2,000 calls of Pro take exactly $1,000. Campaign starts, lead searches and the AI take from the same amount, so nothing is left for them, or the calls stop before 2,000. There is a limit of $100 a day too, which is 200 calls. The page names neither. The same holds for "Unlimited" on a plan without a limit. The pricing page has made the same promise about calls before this branch. Starter's 500 calls take $250, so it isn't affected by the monthly amount.

*Scenario:* a Pro customer uses the plan fully. Near the end of the month calls and AI stop with "your spending limit was reached", although the plan's list says that some are left.

*Fix:* give a paying customer a spending limit that fits the plan, with room for searches and AI. That is the owner's decision, as it is Callora's protection against high costs. Until then, name the daily limit in the panel. A separate backlog item is enough; it need not hold up this branch.

### 2. Low: the explanation of AI tokens promises a little too much

`frontend/src/lib/plan-limits.ts:16`

"Roughly the words that the AI reads and writes" makes a token a whole word. A token is usually shorter: in English, 10 million tokens are nearer to 7.5 million words, and in other languages often fewer. The billing page shows AI usage only in percent, because nobody knows what a token is, so the customer can't compare the two.

*Scenario:* a customer counts on 10 million words and runs out about a quarter earlier.

*Fix:* for example "10 million AI tokens (a token is a word or part of one)", or say what the AI needs them for, as the usage card does.

### 3. Low: "Each month" also stands above the number of people

`frontend/src/components/choose-plan.tsx:43`, `frontend/src/components/plan-controls.tsx:104`

"Each month: Up to 3 people" can be read as three new people a month. The limit is for the whole team at any time.

*Fix:* put people outside the list, or write "Up to 3 people in your team" under a heading such as "What you get".

## CI

`Image — core` failed with exit code 139, a crash of the process, after the check had printed that the service starts and `/health` answers 200. This branch changes nothing that is specific to that image, so it may be chance, but I haven't found the cause. Run it again; if it comes back, look into it before merging, as the same crash could happen on the server.

## Do the tests prove what they say?

Yes for the figures: the billing test checks both answers, a null limit, and that `maxCallsPerMonth` comes first. The text test checks null and 0. Neither compares the figures with the code that enforces them, so a later change there wouldn't be noticed. The minutes and the 20 places come from shared constants, except that lead-service keeps its own copy of the 20.

## Summary for the human

Customers now see all monthly limits of a plan before they choose it, and the numbers are the ones that Callora enforces. Nothing private is shown. One thing needs your decision: Callora also has a spending limit of $1,000 a month and $100 a day for each customer, and Pro's 2,000 calls alone use up the whole month's amount. A Pro customer who uses the plan fully would be stopped early. That was so before this change, but the page now promises more openly. The other two points are wording.

## After the review (main session)

- **1:** filed as CAL-315; the owner decides the amounts.
- **2, 3:** fixed: the text explains a token, and "a month" stands only where it is true.
- The panels also said that use is charged. It isn't at launch (D-032), so those words are gone.
- **`Image — core`:** the check had passed and crashed while leaving. The bundle now runs in a process of its own, which is killed after it has answered. A bundle that dies or doesn't answer still fails the check.

Not rechecked by the reviewer.
