# CAL-174 (parts 4 and 6) — security review

Branch `cal-174b-lead-search`, commit ad0cedb vs db592b9 · Reviewer: security-reviewer · 2026-12-26
Plan: `docs/plans/CAL-174-gemini-limits.md` · Decision: D-016

**Verdict:** PASS WITH NOTES

I found no way to Google Places or Gemini in lead-service without both checks, no mixing of organisations, and no path that embeds or searches a transcript. Nothing here has to be fixed before the merge. Finding 1 is older, but must be fixed before go-live.

No off-limits file, migration or dependency changed. *Run* means I ran it; everything else is by reading.

## Findings

### Medium
**1. Older: with the production compose files, no lead search can work.** `services/campaign-service/src/routes/campaigns.ts:8`, `:253`, `:269`; `docker-compose.compact.yml` and `docker-compose.tiny.yml`, `core`.
Neither file sets `LEAD_SERVICE_URL`, and the code has no default. The address becomes `undefined/internal/scrape`.
*Failure:* every search answers 500 with `lead-service unreachable: Failed to parse URL from undefined/internal/scrape` (*run*: that is the text Node gives; the rest read). Nothing is asked or charged. The answer also shows customers an internal address. Call summaries use the same variable (`:549`).
Fix: set `LEAD_SERVICE_URL: http://localhost:4002` for `core` (production settings: add it to CAL-069), and answer with a fixed text instead of `netErr.message`.

### Low
**2. New: a search that Google can't answer still uses 5 cents of the cap.** `services/lead-service/src/routes/internal.ts:208`, `services/lead-service/src/services/places.ts:54`.
The money is reserved before the key is read and before the circuit breaker is asked, and can't be given back. *Run:* 9 searches while Google failed reserved 45 cents. Google was asked 5 times; for the other 4 the breaker was already open.
*Failure:* during a Google outage a customer who keeps pressing loses part of the day's limit for calls. It would take about 2,000 presses to use up the default $100.
Fix: before reserving, read the key and refuse while the breaker is open.

**3. New: no test notices if `/enrich` loses its organisation filter.** `services/lead-service/src/routes/leadIntel.ts:28`.
The filter is there. Without it all lead-service tests pass (*run*), and organisation A could read and re-score B's lead.
Fix: one test in `geminiLimits.test.ts`: a lead of organisation B gives 404, and nothing is reserved.

**4. Older: a failed lead count answers 500 after leads were added.** `services/lead-service/src/routes/internal.ts:247`.
*Run:* the count failed at the second lead; the answer was "Scrape failed" with 2 leads stored. The second gets no score, and the paid results after it are lost. The Places count next to it was fixed for exactly this (`places.ts:92`).
Fix: catch and log a failed `recordUsage(…, "lead", 1)` in the same way.

**5. Older: an empty `campaignId` is only noticed after Google was paid.** `services/lead-service/src/routes/internal.ts:187`, `:238`.
`""`, `0` and `false` skip both the check and the campaign lookup, and `?? null` keeps them, so the first insert should fail on the foreign key (read, not tried on a real database). campaign-service always sends a real ID, so only another internal caller can do this.
Fix: `campaignId || null`, or refuse everything that isn't a non-empty string or missing.

**6. Add to the item about the "Find Leads" button.** `frontend/src/components/campaign-controls.tsx:33`, `frontend/src/app/actions/campaign.ts:29`.
Besides the keyword and location:
- The page shows `res.count`, but the answer has `created`. Every successful search would say "Found 0 leads".
- `findLeads` doesn't use `explained()`, so in production the reason for a refusal is hidden behind Next.js's general text (criterion 5).
- It sends `limit`; the route reads `maxResults`.

**7. New: a public page still says transcripts are indexed.** `docs/public/sandbox-mode.mdx:18`. Fix: remove the row. The testimonial that praises transcript search (`Testimonials.tsx:8`) is hidden by default; don't show it while the search is off.

## What holds
- **The check comes first.** A search passes the organisation's status and lead quota, the Places limit and 5 cents, in that order, before Google. Billing refusing, failing or unreachable, and a failed read of the limit all stop it (*run*).
- **Searches at once.** Four together with money for one: one 200, three 429, Google asked once (*run*).
- **Scores after the answer.** One reservation for all; `scoreLead` can't ask Gemini without a budget. Refused: scored without Gemini. An organisation closed in the seconds between the answer and the scores still gets those scores (*run*: 3 requests). They are paid from the reservation made before, and `tests/blocked-org-guard.test.ts` already accepts this for leads just found.
- **`/enrich`** refuses blocked and closed organisations at the login check, then reserves 1 cent.
- **Usage.** Tokens and Places results are recorded once, above the limit and for blocked or unreadable answers too (*run*). A search that finds nothing records nothing.
- **Tenants.** `campaignId` is looked up with the organisation. Values that aren't strings give 400 in both internal routes, so none becomes a query filter. `/enrich` takes the organisation from the login.
- **Refusals.** 402, 429 or 503 with a code, never `created: 0`. campaign-service passes the status and body on. No vendor text in answers or logs (*run*). "vendor_unavailable" names Google Places, as before.
- **`/internal/qualify`.** The assertions are unchanged and pass. A refusal adds only an `explanation`. `reserveGemini` and `next()` are outside the breaker, so a refusal is no vendor failure; the guard test fails if `next()` moves inside (*run*).
- **Transcript search.** The switch is checked in the index, the search, the tool and the routes; each check has a test that fails without it (*run*). An older assistant gets an empty result with "Search unavailable.", without a database query. Sandbox calls have no other way to the index.
- **Deleted code.** Nothing imports `geminiGate.ts`, `validateApiKeys.ts`, `chargeScoreTokens`, the two Gemini methods, `TranscriptSearch.tsx` or its two actions. The typecheck passes, the frontend's too.

**Deletion and export of stored embeddings: there is none to break.** No code in crm-service erases or exports `CallEmbedding`, before or after this commit. It is in the "Later" list of the CAL-070 plan (CAL-121, before go-live). Only reindexing ever deleted these rows, and that is now off. If a database already holds rows, they stay until CAL-121 is done.

## Branch `decisions-016` (PR #63)
Commit 4fc7f17 changes only `docs/decisions.md`: 24 lines added, D-016, nothing removed. The branch is built on `cal-126c-verify`. GitHub's comparison with `main` now shows that one commit and that one file, because the CAL-126 commits below it are already in `main`. The file list on the PR page still named the CAL-126 files when I looked; check that it has caught up before merging.

## What I ran
- The suites of lead-service (134) and calling-service (425) and the root tests (1293): all pass. Typecheck of lead, calling, campaign and the frontend (a copy): clean.
- 26 changes to the code, each restored. The tests noticed 25; the other is finding 3.
- Four trial tests, since removed: searches at once, closing during the scores, Google failing nine times, a failed lead count. All on the fake database, with Google and billing faked.

Only read: campaign-service's route, the compose files, billing's check, crm-service's deletion and export.
Not checked: a real database, real vendors, the pages in a browser, and whether an assistant stored at Vapi still has the old tool.

## Summary for the human
A lead search now stops before Google is asked when a limit is reached, the organisation is blocked or billing can't be reached, and its AI scores are paid for once. Transcript search is off everywhere. This can be merged. The small notes can follow, but before go-live the production settings need the address of lead-service: without it every lead search fails. Stored transcript pieces are also not yet covered by the deletion of an organisation (CAL-121).

## After the review (main session)

- **1:** added to CAL-069 (production settings) and CAL-193, on the branch of CAL-169, where the backlog is being edited.
- **2, fixed:** the key and the circuit breaker are checked before money is reserved. A search that Google itself refuses still counts: Google was asked.
- **3, fixed:** a test for another organisation's lead.
- **4:** filed in CAL-194.
- **5, fixed:** an empty or non-string `campaignId` is 400.
- **6:** in CAL-193.
- **7, fixed:** the line is gone.
- Stored embeddings are neither exported nor erased: in CAL-121, before go-live.
