# CAL-317 security review: the status page notices a database outage; too large list files

**Verdict: PASS WITH NOTES.** It does what it says, shows nothing private and changes nothing about login or tenants. One Medium finding should be fixed before the merge, because it is small: requests to the public status page that arrive together each ask the database.

Branch `cal-317-health`, commit `c6daeb0` (PR 228, draft), reviewed 2026-12-30 against `origin/main` (`f64ca63`).

Run: build of `shared`, auth-, platform- and notification-service; type check of the three bundles; notification-service tests (2,736 pass); root tests (1,855 pass); `tests/bundle-health.test.ts` with the old version of three files, in a copy; the real edge bundle against a stand-in for core and io that uses the real `makeHealthHandler` and Prisma client, with a throwaway Postgres that was paused and resumed.

Not run: the core and io bundles as a whole, Docker's own health checks, a deploy, the web app in a browser. The compose files and `deploy.yml` were only read.

## What was checked

| Question | Result |
|---|---|
| Who can reach `/health` of core and io | Only containers on our own network. Neither has a published port, Caddy sends only `/api/*` to edge, and edge passes no `/health` on. Edge's own `/health` doesn't ask the database |
| Can the public load the database through `/api/status` | Yes, a little: finding 1 |
| Checks left hanging after 1.8 seconds | Prisma doesn't cancel them. They wait for a connection up to Prisma's 10 seconds, or keep one until the database answers. No unhandled rejection. After the database came back, all were gone within 1.5 seconds (run). Docker's own check adds one every 15 or 30 seconds, which is harmless |
| What the public page shows | State, response time and one of three fixed texts or an HTTP number. New is "database unavailable". No version, address or error text (run) |
| Docker's health checks, compact and tiny | No change in result: the answer stays 200, and comes after 1.8 seconds at most, within the limit of 5. A database outage doesn't mark the containers as unhealthy |
| Development setup (`docker-compose.yml`) | Its checks read the state. A database that answers after 1.8 to 5 seconds now counts as unhealthy there; before, it didn't. Development only |
| `deploy.yml` | Reads Docker's state only, so nothing changes. As before, a deploy counts as good even if the database can't be reached |
| Upload routes | Login first (`emailMarketing.ts:51`, `coldEmailSequences.ts:44`), the list or sequence is still looked up in the caller's organisation, same limits: 10 MB, one file, same row limit. A refused upload stores nothing |

## Findings

### 1. Medium: status requests that arrive together each ask the database, without a limit

`bundles/edge/src/index.ts:261-282`, `shared/src/observability/health.ts:45`

The answer is kept for 5 seconds, but only once it is complete. Until then every request starts its own round, with one query in core and one in io. The page is public and stands before every request limit (`:330`). This was so before, but the round cost no query then.

While the database hangs, a round takes 1.8 seconds. The 5 seconds count from the start of the round, so about a third of the time nothing is cached, which is just when the database has trouble.

*Scenario (run):* 200 requests at once with a healthy database made 400 checks. With a paused database, about 50 requests a second for 12 seconds left up to 342 checks waiting in a pool of 5 connections. The stand-in played core and io together, so each would have about half. In the real bundles customers' requests use the same pool. Each check is tiny and the queue emptied quickly afterwards, so this makes a slow phase worse rather than causing an outage. With many more requests, the checks could also hold each other up beyond 1.8 seconds, and the page would then say "down" although the database works. I didn't test that.

*Fix:* let requests share the round that is already running (keep the promise, not only the result), and count the 5 seconds from its end. Also keep at most one running database check per process in `ping`: that covers the hanging ones too. A test with several requests at once should count the checks.

### 2. Low: customers of the web app probably don't see the new answer

`frontend/next.config.ts:7`, `frontend/src/app/actions/email-marketing.ts:226-242`

The web app sends the file through a Server Action that takes 4 MB at most, so a larger file is refused there and never reaches the new 413. Also, the action throws the service's error, and Next.js hides the text of thrown errors in production. Read, not run.

*Scenario:* a customer picks a 6 MB list, well within the 10 MB, and gets an unclear error.

*Fix:* check the size in the browser and name the limit that really applies, and return the error instead of throwing it.

## Notes

- A full connection pool also makes the check fail, so the public page can say "Major outage" when the database is only busy. That is defensible, but good to know when somebody asks.
- The page doesn't check Redis. Without Redis the background jobs stop, for example campaign calls, and the page still says "ok".
- The comment at the top of `health.ts` says that Docker must read the state in the answer. The live setup deliberately doesn't. Correct the comment, so that nobody "fixes" the compose file.
- The development gateway's copy in `services/api-gateway/src/observability.ts` doesn't have the time limit, although its header asks to keep both in sync. It asks no database, so nothing is wrong today.

## Do the tests prove what they say?

- With the old `health.ts`, the old edge bundle or the old core bundle, one test fails each time (run). For io, the same source check as for core applies.
- That core and io ask the database is only checked by searching their source. That is acceptable; the helper itself is tested.
- The upload helper is tested with a real upload. No test shows that the two routes use it: putting the old `multer` line back in a route would pass. A request with a too large file to each real route would close this.
- No test covers several status requests at once (finding 1).

## Summary for the human

The public status page now says "down" when our database can't be reached, instead of claiming that all is well. It shows no technical details, and restarts and deploys work as before. One thing should be improved first: if many people, or one person with a script, open the page at the same moment, each request asks the database again. The questions are tiny, but they come when the database is already in trouble, and the fix is a few lines. The new "file too large" answer is correct, but the web app refuses large files earlier with an unclear message, so customers won't notice the improvement yet.

## After the review (main session)

1. Fixed: status requests that arrive together share one round, the 5 seconds count from its end, and each process runs one database check at a time. A check that never ends is given up after 15 seconds. Covered by tests with 20 requests at once and a check that hangs. The run with a paused database wasn't repeated.
2. Kept: the web app's own limit of 4 MB comes first there. The 413 is for direct requests to the API.
3. The comment in `health.ts` is corrected, and a test shows that both import routes use `csvUpload`. Redis is still not checked.

Not rechecked by the reviewer.
