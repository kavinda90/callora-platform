# CAL-193 — security review

Branch `cal-193-find-leads`, commit 39ce1e9 vs `origin/cal-174b-lead-search` · Reviewer: security-reviewer · 2026-12-26
Plan: `docs/plans/CAL-193-find-leads.md`

**Verdict:** PASS WITH NOTES

No search can reach Google without the lead quota, Places limit and spend cap checks, and none can add leads to another organisation. Nothing here has to be fixed before the merge. Finding 5 is older, but this button makes it reachable: fix it before go-live.

No off-limits file, migration or dependency changed. *Run* means I ran it; everything else is by reading.

## New with this change

### Low
**1. A search that Google answers after 10 seconds isn't counted against the plan.** `services/lead-service/src/services/places.ts:71`, `:102`.
The timeout throws before `recordUsage`. Without it, a late answer was still counted.
*Failure:* Google is slow, a search ends at 10 seconds and Google may bill it. `placesScraped` stays the same and the customer gets no leads. The 5 cents reserved before the request stay reserved, so the spend cap still limits the cost. Only the monthly Places count is too low, by at most 20 per search.
Fix: accept and note it in the code, or on `ECONNABORTED` record 20 results. I would accept it: counting results the customer never got is worse.

**2. Five slow searches in a row now stop lead search for everyone for 30 seconds.** `services/lead-service/src/services/places.ts:71`, `services/lead-service/src/lib/circuitBreaker.ts:82`.
The breaker is shared by all organisations, and a timeout now counts as a failure. That is right when Google is slow. A customer can't choose to make Google slow, so I see no way to cause this on purpose through the timeout. See finding 6 for the older part.
Fix: none needed for the timeout.

**3. Some refusals still show "The search didn't finish".** `frontend/src/components/find-leads-form.tsx:47`, `frontend/src/lib/explained.ts:11`.
The form can only show a reason if the answer has an `explanation` or `message`. These have neither:
- the edge's and gateway's request limit (429, `Rate limit exceeded.`);
- the gateway's own spend cap (402, `services/api-gateway/src/middleware/spendCap.ts:83`), used by the development stack and not by the production `edge` bundle;
- a blocked organisation (402, `services/campaign-service/src/middleware/requireAuth.ts:26`), only from a page opened before the block.

*Failure:* in the development stack the gateway asks for 100 cents before lead-service asks for 5, so a customer at the cap nearly always meets the gateway's refusal. They are told to reload and search again, not that the limit is reached. Nothing is searched. Criterion 3 of the plan isn't fully met.
Fix: add an `explanation` to these three answers, in a separate item since they are in other services.

**4. A search for 1 lead uses up to 20 of the plan's search results.** `services/lead-service/src/services/places.ts:68`, `:102`; `frontend/src/components/find-leads-form.tsx:85`.
The recording is older, but the "Up to" field now offers the choice. The number is applied after Google has answered, and all the results are counted.
*Failure:* a customer with 100 results a month chooses "Up to 5", expects 20 searches and is refused after 5.
Fix: send the number to Google as `pageSize`, or say under the form that a search uses up to 20 results.

## Older

### Medium
**5. The blacklist and duplicate checks compare the text of phone numbers.** `services/lead-service/src/routes/internal.ts:225`, `:231`; `services/campaign-service/src/routes/campaigns.ts:319`, `:332`; `services/lead-service/src/routes/blacklist.ts:36`.
Google writes numbers with spaces and dashes (`+1 512-555-0100`). The blacklist keeps what the customer typed, and the CSV import removes the `+1` (`5125550100`).
*Failure:* a customer blacklists `+15125550100`. A search finds that business, neither check matches, the lead is added, and "Start Calls" dials it. The new message says that blacklisted numbers are skipped, and the privacy page says so too. A business imported from a CSV is also added again and called twice. The do-not-call list isn't affected: it normalises both sides (`services/calling-service/src/services/vapi.ts:58`).
Fix: normalise to E.164 when a blacklist entry or lead is written and in all three comparisons, with a test that uses Google's format. File it with "before go-live".

### Low
**6. A request that Google rejects counts as a Google failure.** `services/lead-service/src/lib/circuitBreaker.ts:63`, `:82`.
Any error counts, a 400 for the customer's own text included.
*Failure:* if a customer finds a text that Google answers with 400, five searches in a row (25 cents) stop lead search for all customers for 30 seconds, and one more after each pause keeps it stopped. I didn't look for such a text, because that needs Google. A broken Unicode character does pass our checks (`"\ud800"` is a string of length 1).
Fix: don't count 400 as a failure, and refuse text for which `isWellFormed()` is false.

**7. The development gateway takes $1 of the cap for each search.** `services/api-gateway/src/index.ts:261`.
`spendCap({ action: "campaign-run" })` covers every POST under `/api/campaigns`, so a search reserves 100 cents there, then 5, then up to 1 for scores. With the default daily cap of $100 that is 94 searches, after which calls stop too. The production `edge` bundle doesn't have this check (`bundles/edge/src/index.ts:315`), so the plan's 5 cents are right there.
Fix: reserve there only for `/call` and `/call-leads`.

**8. The hourly limit per organisation never applies.** `services/api-gateway/src/middleware/rateLimitOrg.ts:120`, `services/platform-service/src/risk/rateLimit.ts:35`.
The gateway asks for `campaigns:hour`, platform-service knows only `campaigns_hour` and answers 400, and the gateway then lets the request through. The production `edge` has no such limit at all. Searches are therefore limited by 120 requests a minute per user, the plan and the spend cap.
Fix: use one name in both, and decide whether production needs it.

**Already filed:** `LEAD_SERVICE_URL` is missing for `core` in production (CAL-069). Until then a search answers 503 with a fixed text, and nothing is asked or charged.

## What holds
- **Tenants.** The organisation comes from the login. The campaign is looked up with it in campaign-service and again in lead-service, before anything is reserved. An `organizationId` or `campaignId` in the body is ignored (*run*).
- **Checks before Google.** `findLeads` has one caller, `/internal/scrape`. Quota, Places limit, key and breaker, then 5 cents, in that order; each refusal stops the search (*run*). The change doesn't touch this order.
- **Input.** Both texts must be strings of 1 to 100 characters after trimming; objects, spaces and long texts are 400 before lead-service is asked (*run*). `maxResults` is passed on unchecked, but lead-service turns anything into 1 to 20 (*run*).
- **Answers and logs.** campaign-service logs only the error's name and answers with fixed texts; the internal address is gone from both (*run*). lead-service logs no search text, names or phone numbers (*run*). Google's error text and the key are in neither.
- **The form.** A search starts only from the submit handler; nothing runs on load or on refresh, and nothing repeats a failed request. The button is off while a search runs, and a second submit returns at once. Two tabs can still search twice, and each search is checked and counted.
- **A late answer.** The checks (up to 5 seconds), Google (10) and saving the leads can together pass the web app's 15 seconds. The search then finishes on the server, and the text tells the customer to reload before searching again.
- **Statuses.** The form shows for AI campaigns in the same five statuses as the old button. The server doesn't check status or type. Leads added to a running campaign aren't dialled until the next start, because the job holds a fixed list, so this isn't a problem.

## Tests
Removing the organisation filter, the text checks, the address-free error or the timeout would each fail a test (by reading; I changed no code). Not covered:
- **The form and `findLeads` in the web app.** The original fault was there: wrong field names in both directions. A test that `findLeads` sends `keyword`, `location` and `maxResults` and returns an `explanation` would catch it.
- The new `explanation` when the breaker is open. `geminiLimits.test.ts:374` checks only the status.
- campaign-service's 500 answer, which used to contain the error's text (`campaigns.ts:288`).

## What I ran
- The suites of campaign-service (166) and lead-service (138): all pass. Typecheck of both: clean.
- A local server that never answers, and one that answers slowly: axios ends the first at the timeout, but not the second, because the timeout measures silence and not the total time. `signal: AbortSignal.timeout(10_000)` would limit the total. Google sends small answers at once, so I don't count this as a finding.

Not checked: the page in a browser, the frontend's typecheck and lint (it isn't installed in this worktree; CI must be green), a real database, and Google itself.

## Summary for the human
The "Find Leads" button now works, and each search is checked against the customer's plan and spend cap before Google is asked. It can be merged once CI is green. Before go-live, fix the blacklist comparison: a number that a customer has blacklisted can be found again by a search and called, because the two are written differently. The other notes are small and can follow.

## After the review (main session)

- **1 and 2:** accepted. The spend cap still counts a search that ends after 10 seconds.
- **3, 6, 7, 8:** filed in the backlog as CAL-195 to CAL-197.
- **4:** fixed. Google is asked for as many places as the customer wants (`pageSize`).
- **5:** the blacklist part is fixed by CAL-097 (PR #62). The duplicate check is filed as CAL-198.
