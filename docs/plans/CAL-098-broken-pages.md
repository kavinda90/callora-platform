# CAL-098 — Broken tenant pages in the production build

needs-approval: no (bug fix, backlog order) · type: bug · owner: frontend-dev · services: none

## Problem
From `docs/reviews/CAL-023-security.md`, "Older problems".
- `/campaigns/[id]` answers 500: `campaign-progress.tsx` calls `useSession` with no provider. Its live stream would also put the login token in a URL, and no service has the route.
- Next 16 passes `params` and `searchParams` as promises. Ten detail pages read `params.id` without awaiting it and ask for `undefined`; two list pages ignore their filters.
- The "Customer portal" link on `/billing` sends a GET to a POST-only route (405).

## Change
- Campaign page: delete `useCampaignProgress`. The page reads `/campaigns/:id/progress` on the server while the campaign is calling, and `CampaignProgress` only draws it.
  `CampaignRefresher`, which already calls `router.refresh()` while a campaign runs, pauses while the tab is hidden.
- Await `params` / `searchParams` everywhere in `frontend/src/app`.
- Portal: a POST form. Because the API can refuse (not an admin, no Stripe customer), the route answers a failure with a 303 back to `/billing`, which shows a message,
  instead of showing raw JSON. The route stays POST only.

## Not included
- `services/`, new dependencies, `settings/data` and `actions/gdpr.ts` (CAL-070).
- Buttons for a paused or cancelled campaign, and the other items in the log.

## Log
- 2026-12-25 frontend-dev: done. `tsc --noEmit` and `npm run build` pass; ESLint on the files changed against `origin/main` has no new problems (136 there, 130 now).
  Standalone build against a fake API in headless Chrome: the ten detail pages and two filtered lists send the right ID and filters; the campaign page renders for draft,
  running, calling, paused and completed; it refreshes while visible, not while hidden, and stops when the campaign ends; no token in any URL; the three portal buttons send a POST,
  a refusal shows the message, GET stays 405. The real backend and Stripe were not used.
- Found, not fixed:
  - billing-service `/portal` looks only at `Subscription.stripeCustomerId`; PAYG customers are saved in `TenantProvisioning.stripeCustomerId`, so they are refused (read only).
  - `CampaignControls` has no buttons for `PAUSED_QUOTA` or `CANCELLED` campaigns.
  - The campaign page turns any API error into "not found", including one during a refresh, which also ends the refreshing (read only).
  - "Campaign complete!" pops up on every visit to a completed campaign. "calls completed" counts calls dispatched (read only).
  - `/billing/upgrade` has no caller and returns the API's errors as raw JSON.
