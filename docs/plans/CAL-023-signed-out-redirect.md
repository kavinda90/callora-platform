# CAL-023 — A signed-out user reaches the login page

needs-approval: no (backlog order, D-010) · type: bug · owner: frontend-dev · area: `frontend/src` only

## Spec

**Problem** (`docs/reviews/CAL-061-security.md`, finding 6). The API answers 401 when a session has expired or been revoked, but the frontend session
cookie stays valid. Pages show an error, and a reload lands in the onboarding wizard, because `getOnboardingStatus` turns every failure into empty
settings, which reads as "onboarding not complete".

**Acceptance criteria**
1. When the API answers 401 because the session is no longer valid, the user is signed out of the frontend (session cookie removed) and lands on `/login`
   with a short notice. This holds on a page load, on a reload, and for a Server Action started from a client component.
2. No redirect loop: `/login` shows the form after this, whatever cookie was there.
3. A 402, 403, 429, 5xx, timeout or network error never signs anyone out.
4. A 401 that is about something else (for example a wrong current password or 2FA code) shows its own error and signs nobody out.
5. The onboarding wizard and the email verification page open only on a real answer from the API. If settings can't be loaded, the dashboard shows as it does
   for an unreachable backend today.
6. A `catch` in a page or action does not swallow the redirect.
7. The super-admin area (`/admin`, `platformApi.ts`) is unchanged.
8. Another website can't use the sign-out step to redirect a user to an address of its choice.
9. The access token never appears in a URL, a log or a client component's props.
10. `npx tsc --noEmit` and `npm run build` pass, and ESLint reports no more errors than on `main`.

**Out of scope.** What an overdue or suspended customer can reach (CAL-071); the data page's wrong addresses (CAL-070).

## Technical plan

- `fetchWithAuth` recognises a session 401 and redirects to one route handler that removes the NextAuth cookies (including the `__Secure-` and chunked
  names) and redirects to `/login`. Server components can't change cookies, so the route handler is needed.
- Callers that catch errors re-throw Next.js redirects (`unstable_rethrow` from `next/navigation`).
- Code that calls the API without `fetchWithAuth` uses the same check.
- No new dependency. Rollback: revert.

## Log
- 2026-12-25 main session: spec and plan written
- 2026-12-25 frontend-dev: session 401 signs out to /login; Server Actions clear the cookie themselves (a redirect to the route handler alone leaves it set), renders use /session-expired; catches re-throw; wizard needs settings (a2d0723)
- 2026-12-25 security review: PASS WITH NOTES. Added a test that ties the messages to the backend and fixed the deal form alert; older problems filed as CAL-098 and CAL-099.
