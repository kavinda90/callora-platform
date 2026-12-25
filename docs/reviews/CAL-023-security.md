# CAL-023 — security review

Branch `cal-023-signed-out-redirect` vs `origin/main` (a8b6de6..8c79052; code a2d0723). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-023-signed-out-redirect.md`. Origin: `docs/reviews/CAL-061-security.md` finding 6.

**Verdict:** PASS WITH NOTES

A revoked or expired session now ends at `/login` with the notice, from page loads, in-app navigation, Server Actions and the billing route handlers. No other failure I tried signed anyone out. Findings 1 to 3 are Low
and don't block the merge. The older problems, 4 to 8, need their own backlog items; 4 and 5 break main pages and should be fixed before go-live.

## Verified by running
I ran the branch's production standalone build against a fake API, with raw requests and with headless Chromium. Two servers were used, one with an `http` and one with an `https` `NEXTAUTH_URL`.

| Check | Result |
|---|---|
| 50 pages, each of the three session messages | 49 redirect to `/session-expired`. `/verify-email-pending` calls no API and shows normally |
| 192 of 199 tenant Server Actions, same three messages | 303 to the login page, session cookie removed in the same response. The other 7 don't send the session token (4 password and verification actions, `register`, `getSpendCap`, `getAssignedNumber`) |
| POST `/billing/portal` and `/billing/upgrade` | Session 401 gives 303 to `/session-expired`; success still goes to the returned Stripe address |
| Other 401s (wrong password, 2FA, internal token, missing token, different case, non-JSON or nested body), 402, 403, 429, 500, 503, dropped connection | No sign-out. 16 variants on 5 pages; 7 of them on all actions; 4 of them on the billing routes. A 403 or 500 carrying a session message doesn't sign out either |
| API that never answers `/settings` | Dashboard after the 15-second timeout, no sign-out |
| Only one of several parallel calls answers 401 (settings, credits, provisioning, status, `auth/me`, activity, GHL calendars) | The pages that make that call redirect |
| Action succeeds, then the page refresh in the same response gets the 401 | The action's result is kept and the refresh goes through `/session-expired` |
| Errors shown as success | For 503 and 402, every action that sends the session token fails or returns an error or `null` |
| Loops | `/dashboard` and `/onboarding` reach `/login` in two redirects. `/login` shows the form with a dead or garbage cookie. No loop for 402, 429, 503, unverified or unfinished onboarding |
| Token and personal data | The test token appeared in no response or server log; the test name and email appeared in no server log |

**`/session-expired`**
- The destination is always `/login?reason=session-expired`. Query strings, line breaks in the query, `Host`, `X-Forwarded-Host` and `//evil.test` paths don't change it or add a header.
- It removes the plain and `__Secure-` names, whole or in chunks, with `Path=/`, `HttpOnly`, `SameSite=lax`, no domain (NextAuth's defaults here), and `Secure` on the `__Secure-` ones. NextAuth has no `__Host-` session
  cookie; its `__Host-` CSRF cookie, look-alike names and `callora_platform_token` are left alone.
- The 307 has no `Cache-Control`. Browsers don't store a 307 without one, and Chromium asked again each time.
- No link in the app points to it. Prefetch requests for `/dashboard` with a dead session didn't return the redirect, and hovering over every link on a page requested `/session-expired` 0 times.
- From another site, an image, iframe and `fetch` did not sign the user out, because the cookie is `SameSite=Lax`. A clicked link did (finding 2).

**Onboarding.** When `/settings` fails, a user who hasn't finished onboarding sees the dashboard until it answers again. This skips no enforced step: login refuses unverified users (`services/auth-service/src/routes/auth.ts:172`),
no service blocks anything on `onboardingStep`, and the wizard's sandbox button already completes it without payment. An unverified user's answer still leads to the verification page. Overdue and suspended customers (402) now
reach the dashboard instead of the wizard, which CAL-071 should take into account.

**Build and scope.** `tsc` has 0 errors, the production build passes, and ESLint reports 221 errors and 17 warnings on both the base and the branch. There is no migration, dependency, service, admin or CLAUDE.md §7 change.

## Findings from this change
**1. Low: nothing fails if the backend's wording changes.** `frontend/src/lib/deadSession.ts:18-22` matches three exact texts from `shared/src/auth/index.ts:78-79` and `services/api-gateway/src/middleware/tenantAuth.ts:52`.
Service tests check only "Token revoked". Rewording either of the other two would bring back the original bug with every test passing. Fix: a root test that compares both sides, or a stable error code from the API.

**2. Low: another site can sign a user out with a link.** `frontend/src/app/session-expired/route.ts:11` acts on any GET that carries the cookie, and I confirmed it with a cross-site link. The user only has to sign in again;
nothing is exposed or redirected elsewhere. Acceptable, and the code says so. Optional: skip the removal when `Sec-Fetch-Site` is `cross-site`, and add `Cache-Control: no-store`.

**3. Low: some forms show "NEXT_REDIRECT" on the way to the login page.** Many client `catch` blocks weren't updated. The user still reaches `/login` and the cookie is removed. The visible case is
`frontend/src/components/deal-board.tsx:135`, which opens an alert reading "NEXT_REDIRECT" (seen in Chromium). The others I read set an inline error or a toast. Fix: `unstable_rethrow(err)` there too.

## Older problems, not from this change
**4. High (function, not security): the campaign page crashes in production.** Confirmed by running. `frontend/src/components/campaign-progress.tsx:18` calls `useSession` with no `SessionProvider` anywhere, so
`/campaigns/[id]` answers 500 and shows "Something went wrong". I ran it with a running campaign; the call comes before the status check, so by reading every campaign is affected. Remove `useSession` and the live stream and keep the 10-second poll. Don't add a
provider, because that would switch on finding 6.

**5. High (function, not security): detail pages ask for the ID `undefined`.** Confirmed by running for nine tenant pages: deals, coaching, scorecards, cold-email domains and sequences, email lists and campaigns, outreach,
webhooks. For example, `(dashboard)/pipeline/[id]/page.tsx:23` requested `/api/deals/undefined`. `admin/tenants/[id]/page.tsx:8` has the same code (read only). In Next 16 `params` must be awaited. `settings/audit-log/page.tsx`
and `email-marketing/campaigns/page.tsx` read `searchParams` the same way, so their filters are probably ignored (read only). `ignoreBuildErrors` is on, but `tsc` doesn't catch this either.

**6. Medium, not reachable today: access token in the progress stream's URL.** Confirmed by reading. `frontend/src/hooks/useCampaignProgress.ts:46` puts the login token in the query string, where proxies and logs can keep it.
Finding 4 stops it from running, no service has a `/progress/stream` route, and the gateway accepts tokens only in the header. Delete the hook together with finding 4.

**7. Medium (function): the "Customer portal" link never works.** Confirmed by running: GET `/billing/portal` answers 405. `(dashboard)/billing/page.tsx:70` links to a route that only has POST (`billing/portal/route.ts:8`).
Use a form or the existing `openBillingPortal` action. Don't add a GET handler, because links are prefetched.

**8. Medium: two Server Actions read any organisation's data without a login.** Found during this review and confirmed by running. `getSpendCap(orgId?)` (`frontend/src/app/actions/spend-cap.ts:21`) and `getAssignedNumber(orgId?)`
(`frontend/src/app/actions/phone-number.ts:21`) use the organisation ID from the caller together with the internal service token. A POST with no cookie and `["victimorg"]` was forwarded for that organisation. It returns
spend and caps, or the phone number, and changes nothing. An attacker needs the action's ID, which I found in neither the browser JavaScript nor the settings page, and an organisation ID. It still breaks CLAUDE.md rule 1. Fix: remove the parameter and
use the session's organisation, or move both out of `"use server"` files.

## Not checked
- The real backend, database, Caddy and TLS. `Secure` cookies were checked in response headers, not in a browser over HTTPS. Browsers other than Chromium were not used.
- Real NextAuth sign-in: test cookies were made with its own encoder. Google and Microsoft sign-in were not tried.
- Some pages failed on the fake API's simplified data when the API was healthy (`/billing`, `/analytics`, one cold-email domain and one deal page), so their normal content was not checked.
- The base branch was linted but not built. Findings 4 to 8 are called older because the lines at fault are not in this diff.

## Summary for the human
This is safe to merge. People whose session was ended are now taken to the login page, and problems such as an overdue payment, a rate limit or an outage don't sign anyone out. The new sign-out address can't send users to
another site, and the admin login is untouched. The three notes are small. Separately, the review confirmed that the campaign page and nine detail pages don't work in the production build, the customer portal link is broken,
and two small lookups don't check who is asking. Those existed before and should go on the backlog, with the broken pages fixed before go-live.
