# CAL-037 parts 1 to 4 and CAL-175 — security review

Branch `cal-037-checks` (ad16903) vs `origin/main`. Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-037-job-ids.md`, section 2, PR 1 to PR 4, and the Log

**Verdict:** PASS WITH NOTES

I found no way to reach an internal address through a customer webhook, no Gemini summary without both checks, and no way to start a marketing email. Finding 1 is older, but must be fixed before PR 6 or 7 switches webhook delivery on.

No off-limits file, migration or dependency changed.

## Findings

**1. Medium, older: an emoji at the wrong place sends a webhook three times.** `services/crm-service/src/lib/publicPost.ts:197`, stored at `services/crm-service/src/workers/webhookDeliveryWorker.ts:112`.
The answer is cut after 1000 UTF-16 units. If that splits an emoji, Prisma can't write the row and throws, so BullMQ tries again.
*Run* with the real worker, Prisma and Postgres: an endpoint answering 200 with 999 letters and an emoji got **3 requests**, and the row stayed `PENDING` with 0 attempts. The worker on `main` does the same.
*Scenario:* a customer's endpoint answers with a long page that has an emoji there. Every event arrives three times and looks as if it was never sent.
Fix: after the cut, `.replace(/[\ud800-\udbff]$/, "")`. Test it with a 200 answer.

**2. Low, older, matters from PR 6: slow DNS can hold up the whole `core` process.** `publicPost.ts:111`.
`dns.lookup` uses Node's 4 shared threads and can't be cancelled. The 10-second limit frees the job, but not the thread. *Read, not run.*
*Scenario:* an admin points webhooks at a name whose DNS server never answers and keeps pressing "test". Four hanging lookups delay every other name lookup in `core`, including those for Gemini.
Fix: `dns.promises.Resolver` with a short timeout and `cancel()`, or a rate limit on "test" and "redeliver".

**3. Low, new: waiting for the spend-cap lock has no limit.** `services/billing-service/src/spendCap.ts:80`.
Prisma's 5-second limit doesn't stop a statement that waits for a lock. *Run*, with the row held for 60 s by another connection and a pool of 13: 20 checks for that organisation waited up to 60 s, and a check for **another** organisation failed after 2 s.
Normal load is fine: 3000 checks at once for one organisation took 1.1 s, all counted. So this needs a stuck transaction.
It matters because two callers allow the action when the check fails (both older): the gateway (`services/api-gateway/src/middleware/spendCap.ts`, "soft-allow") and cold email (`services/notification-service/src/lib/coldEmailBilling.ts`). `/internal/qualify` and the test send refuse.
Fix: ``await tx.$executeRaw`SET LOCAL lock_timeout = '2s'` `` before the lock.

**4. Low, older: two callers still overwrite the status that `/internal/qualify` now protects.** `services/campaign-service/src/routes/campaigns.ts:565`, `services/calling-service/src/routes/demo.ts:226`.
"Run follow-ups" sets `QUALIFIED` or `DISQUALIFIED` after the call, whatever the status is. It reads `isQualified`, which the route doesn't return, so the result is always `DISQUALIFIED`. The demo sets `CALLED`. *Read.*
*Scenario:* someone says "stop calling me" in a follow-up call. The lead becomes `DO_NOT_CALL`, then `DISQUALIFIED`. They are **not** called again, because the dial checks `doNotCall` and the do-not-call list, not the status. The page is wrong.
Fix in a separate item: leave the status to `/internal/qualify`.

**5. Low, older: a Gemini answer without text isn't counted.** `services/lead-service/src/services/gemini.ts:65`.
`response.text()` throws for an answer Google blocked, before `recordTokens` runs. *Run:* an organisation with 999 of 1000 tokens made two paid requests, and the count stayed 999. Each still reserves 1 cent, so the spend cap limits it.
Fix: record the tokens from `usageMetadata` before reading the text.

**6. Low, new: 1 cent is reserved although no request is made.** `services/lead-service/src/routes/internal.ts:84`.
The circuit breaker is asked after the reservation. *Run:* 9 attempts with Gemini down gave 5 requests and 9 reservations. PR 9's retries will add to it. The error is on the safe side.
Fix: refuse with 503 before the reservation when the breaker is open.

**7. Low, new: the job-id guard misses common ways to write an id.** `tests/job-ids.test.ts:63-88`. *Run*, each put in a source file:

| Caught | Missed |
|---|---|
| inline, `addBulk`, flow child | an id from a helper function, `[..].join(":")`, `.concat()`, an object member, `opts.jobId = …`, an imported constant, a function parameter, `` `…`.toLowerCase() ``, `const deduplication = { id }`, `upsertJobScheduler("a:b")`, a raw organisation id such as `pool::415_x` |

*Scenario:* someone moves the ids into `jobIdFor(id)`. The guard passes and the jobs are never queued.
Fix: fail on any `jobId` the guard can't read, with a short list of exceptions. Keep `acceptedByBullMQ` in every route test of PRs 6 to 9.

**8. Low, new: code changes the tests don't notice.** 54 changes tried, 35 caught. Worth a test:

| Area | Change that still passes |
|---|---|
| `geminiGate.ts` | the usage lookup without `organizationId`; without the period |
| `internal.ts` | the status update without `organizationId` (the lead was already checked, so harmless today) |
| `spendCap.ts` | no monthly cap; no monthly reset; the reset dates not saved; the lock on the wrong column; no `skipDuplicates` |
| `publicPost.ts` | a default time limit of hours; `http` allowed whenever `NODE_ENV` isn't `production`; no `agent: false`; error codes not filtered |

The usage lookup matters most: without its filter, one customer's use would block another. For `spendCap.ts`, a check on real Postgres in `tests/integration/` would cover the lock. The other survivors in `publicPost.ts` (text cap, `inflate.destroy`, `aborted`, `close`, zone id, DNS error text) are backed up by another check or have no visible effect.

## Answers

**1. Webhook destination.** *Run on Node 22.23.5*, with local servers and a fake resolver:
- 29 URLs, all refused: octal, hex, short and decimal numbers, full-width and percent-encoded digits, trailing dots, IPv4-mapped, NAT64, 6to4, zone ids, `nip.io` style names, backslashes and credentials. Those with a normal name were refused on the address, after one lookup.
- Mixed answers are refused and the private address gets no connection. A lookup that answers after the time limit opens none.
- 101, 304, broken answers, endless headers, trailers and chunk extensions all end. Eight endless streams of 103 answers end at 10 s and use about 36 MB.
- Proxy variables are ignored, while a normal request in the same process did use the proxy.
- A customer reads only a fixed message, an error code, or the start of their own server's answer. BullMQ and the log get a code or a status.
- *Read:* our own public address can be reached, as from the internet. Compose opens the database, Redis, gateway and frontend on 127.0.0.1 only.

**2. Gemini checks.** Every 503 I produced meant no request. A missing Gemini key gives 500 although no request was made, which is the safe way round. Lead, usage and status are read and written for the lead's organisation. The status changes only from `CALLED`, `QUALIFIED`, `DISQUALIFIED` or `FAILED`. *Read:* requests at the same moment can all pass just under the token limit; the spend cap still counts each. Lead scoring and search are unchanged and outside this item (CAL-133).

**3. Spend cap.** *Run on Postgres 17 with all migrations:* 40 checks at once without a row and a cap of 10 gave 10 allowed and 10 counted. The version on `main` allowed 28, counted 5 and failed 12. Day and month resets are right with 15 at once. No deadlock with the admin's cap change at the same time. An unknown organisation gives an error and no row.

**4. Campaigns and automations.** *Read:* every place that sends, queues or changes these rows. Send, schedule, resume, all three ways to switch on, the trigger, and jobs already queued do nothing. What still changes rows only stops work or records Resend's events: pause, the pause for blocked organisations, organisation deletion, open and bounce counts. Test send, pause and campaign drafts don't use the switches and are unchanged. Test send and draft edits pass in the notification tests (*run*); no test covers the pause route.

**5. Frontend.** *Read:* all three actions return the explanation, and both pages show it and leave the switch as it was. "Activate immediately" is off by default. *Run:* typecheck passes.

**6. Midnight fix (ad16903, landed during the review).** Cold email's sending hours now treat midnight as hour 0. *Run on Node 22:* no difference over 400 days in 4 time zones; I had no Node 20 to test. `services/campaign-service/src/lib/callWindow.ts:85` still has the old form, but hour 24 counts as outside calling hours, so nobody is called because of it.

## What was run
- Tests of crm, lead, billing and notification at 55aedcc, plus the two root guards; lead, calling and the new cold-email test again with ad16903: all pass. Typecheck of those five services and the frontend.
- The probes and code changes above, in a copy outside the worktree. Postgres on 127.0.0.1:54392, stopped and deleted.
- Not run: Redis, a real BullMQ queue, real DNS, valid TLS, a browser, `npm run test:all`.

## Summary for the human
Safe to merge: it switches nothing on and makes four things stricter. A customer's webhook can't be used to look inside our network, a call summary is paid for only after both limits are checked, and marketing email can't start by any route I found. The spend cap now counts correctly when many checks arrive together. Before webhook delivery is switched on (PR 6 and 7), fix finding 1, or some customers will get events three times. The rest can be follow-ups; finding 3 is one line and fits in this branch.

## After the review (main session, 2026-12-26)
- **1, 3, 5: fixed**, with tests for 1 and 5. A check that waits 2 seconds for the row fails; what callers do then is older and goes to the backlog.
- **2:** goes to the backlog, before part 6. **4:** the campaign route is fixed in PR #53, the demo with CAL-176.
- **6: accepted**: at most 1 cent an attempt, and only while Gemini is down.
- **7:** six more forms are found now. An imported constant and an id that contains `:` itself are not; parts 6 to 9 test the real options with BullMQ's own check.
- **8:** tests added for usage per organisation, the monthly cap, the resets, the lock and `skipDuplicates`.
