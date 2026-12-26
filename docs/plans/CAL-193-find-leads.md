# CAL-193 — The "Find Leads" button works

**Approved by Kavinda on 2026-12-26**, knowing that customers' searches then cost money at Google, within
each customer's limits and spend cap. Builds on CAL-174 part 4 (PR #64), which checks those before Google is asked.

## Problem

The button sent only `limit`; the server needs `keyword` and `location` and answered 400. It read `res.count`
where the answer has `created`. Reasons for a refusal never reached the customer, and one error text held an
internal address.

## Changes

- **frontend:** `find-leads-form.tsx` on the campaign page asks for a business type, a place and a number (1–20).
  It shows what was added, what was skipped, or why the search was refused. AI campaigns only, in the statuses in
  which the button was shown before.
- **campaign-service:** `POST /campaigns/:id/scrape` accepts trimmed strings of 1–100 characters; fixed error texts.
- **lead-service:** the Google request ends after 10 seconds, below the web app's 15, so that a slow search isn't
  shown as failed and paid for a second time. An unavailable search has an `explanation`.

## Acceptance criteria

1. A search adds leads to the caller's own campaign only.
2. Nothing is searched without both texts, or for another organisation's campaign.
3. Every refusal shows its reason; no answer or log holds an internal address.
4. A search happens only when the form is submitted.

## Deploy

`LEAD_SERVICE_URL` is missing for `core` in the production compose files. Until CAL-069 adds it, the search
answers "not available right now" in production.

## Log

- 2026-12-26: built with tests. The page hasn't been viewed in a browser.
- 2026-12-26: security review PASS WITH NOTES. "Up to" now also limits what Google returns, and so what counts towards the plan.
- 2026-12-26: PR #62 merged in; the form also shows for stopped and cancelled campaigns, like the button did there.
