# CAL-313 security review: packages that no service uses

**Verdict: PASS WITH NOTES.** Nothing that is removed is still used, and no package that stays changes its version, source or integrity value. One low finding: two old lock files still name the removed packages.

Branch `cal-313-packages`, commit `151d9fa` (PR 223, draft), reviewed 2026-12-30 against `origin/main`.

Run: root tests (1,848), lead (297), platform (139), auth (320); build of `shared`; type checks of api-gateway, auth, lead, platform and notification. The old and new lock files were compared entry by entry. CI built the three production images from this commit, and their checks passed.
Not run: an install, an image build of my own, and the images of the single services. The backend, migration and restart jobs in CI were still pending.

The first run of the root tests had one failure, on a busy machine and beside two other suites. I didn't keep the name of the test. Three full runs after it passed without a change, so I take it for a test that depends on time, but I can't say which one. The backend job in CI decides.

## What was checked

| Question | Result |
|---|---|
| Is a removed package still used? | No. I searched the services, bundles, `shared`, seeds, `scripts/`, workflows, compose files and Dockerfiles, for `import`, `import()` and `require`. The admin seed uses `bcryptjs`, which stays. |
| Does something now rely on a package it doesn't declare? | Nothing new. Outside tests and test settings I found two undeclared imports, both older: `express` in `shared` and `@callora/shared` in api-gateway. |
| Second Prisma client | Gone from the lock file. Every service uses the one generated in `shared`; `shared` still declares `@prisma/client` and `prisma` 5.22. The migration check in the core image passed. |
| Error reporting | `@sentry/node` 8.55.2 stays, declared by `shared` and api-gateway as a normal dependency, so removing development packages from the images keeps it. It loads here from both places. Each of the three images contains `shared`, but I conclude this from the lock file; no check looked for it in an image. |
| Lock file | Only removals. For packages that stay, two flags changed: `fsevents` and `typescript` are now marked as for development only, which is right. No version, address or integrity value changed, and nothing was added. |
| What each package resolves to | The same version as before for every declared dependency of every entry in the lock file. |
| `zod` in lead-service | The same: 3.25.76 from the root folder, before and after. It was used without being declared. |
| platform-service | Keeps its own `zod` 4.3.6 and `bcryptjs` 3.0.3; auth-service keeps `bcryptjs` 2.4.3. Password checks are unchanged. |
| Off-limits files, secrets | Not touched |

There is a gain in security: fewer packages from outside, and `bcrypt`, which brought a native part, is gone.

## Findings

### 1. Low: two old lock files still name the removed packages

`services/api-gateway/package-lock.json:14`, `services/platform-service/package-lock.json`

Both services have a lock file of their own beside the root's. The gateway's still lists `express-http-proxy`; platform-service's still lists `bcrypt` and the second Prisma client. Both were out of date before: they lack `ioredis`, for example. The production images and CI use the root's file. Only the images of the single services read these two (`docker compose up`), and `npm install` there corrects the difference.

*Scenario:* a scanner for known weaknesses reports packages that Callora doesn't use, or someone runs `npm ci` in one of these folders and it fails.

*Fix:* delete both files, with CAL-314, which decides about the single images.

## Do the checks prove what they say?

Mostly. The image check loads every service and worker, so a missing package that is loaded at the start would be noticed. It doesn't check `@sentry/node`: both places that load it catch the error and go on without error reporting (`shared/src/observability/sentry.ts:32`, `services/api-gateway/src/observability.ts:35`). One line in `tests/image-check.cjs` that resolves it from `shared` would keep it so.

## Summary for the human

This change removes packages that Callora installed but never used, among them a second database client. I found no place that still needs one of them, and everything that stays has exactly the version it had. By the lock file, error reporting stays in all three production images; I didn't look inside the images for it. Two old lists of packages can be deleted later. Merge when the remaining CI jobs are green.

## After the review (main session)

- **1:** added to CAL-314.
- `tests/image-check.cjs` now checks that the package for error reports loads in each image.

Not rechecked by the reviewer.
