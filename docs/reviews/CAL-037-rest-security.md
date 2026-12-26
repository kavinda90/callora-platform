# CAL-037 parts 6, 7 and 9 — security review

Commit `b484c7b` on `cal-037b-job-ids`, against `7728067`. Reviewer: security-reviewer · 2026-12-26

**Verdict:** PASS WITH NOTES

The webhook buttons can't reach an internal address or another customer's data, and a finished call is still summarised at most once and re-armed at most once. Nothing here blocks the merge. Fix finding 1 before CAL-030, and findings 2, 6, 7 and 8 before CAL-088.

No off-limits file, migration or dependency changed.

*Run* means I ran it, *read* means I only read the code.

## New: caused or switched on by this diff

**1. Medium, before CAL-030: one customer can hold up every customer's webhooks.** `services/crm-service/src/workers/index.ts:21`, `services/crm-service/src/routes/webhooks.ts:345,377`. *Read.*
All customers share 8 deliveries at a time, and each may take 10 seconds: 48 a minute if none answers. The only limit on the buttons is the general 120 requests a minute per user (`bundles/edge/src/index.ts:125`), and each press is tried up to three times.
*Scenario:* an admin points a webhook at a server that never answers and presses "test" 48 times a minute from a script. Other customers' deliveries wait for as long as that goes on. Today only the two buttons are affected, but after CAL-030 so are all email events.
*Fix:* limit "test" and "redeliver" per organisation, for example 10 a minute with a 429 that explains it. Also limit how many deliveries of one organisation run at once, for example 2 of the 8.

**2. Medium, before CAL-088: when Redis is down, nothing is refused; the request hangs.** `webhooks.ts:165`, `services/notification-service/src/lib/webhookEmit.ts:47`, `services/calling-service/src/routes/webhook.ts:339`.
All three queues use `maxRetriesPerRequest: null`, so `add` waits for Redis instead of failing. *Run* with the installed BullMQ and a throwaway Redis: after Redis was stopped, `add` was still pending 15 seconds later. When Redis came back, the job was stored.
- The new 503 and `could not be queued` therefore don't appear in the case they were written for. The tests reject `add` by hand.
- *Scenario, buttons:* the page gives up, the delivery stays `PENDING`, the admin presses again, and all of them are sent when Redis returns.
- *Scenario, Vapi:* its webhook gets no answer until Redis is back. For an outreach call, the result is posted only after `add`, so it waits too.

*Fix:* give `add` a time limit of about 3 seconds at these three places. A job may still be stored after the limit, so the button's text should say "may not have been sent". In `webhook.ts`, post the outreach result before `add`.

**3. Low: a slow IPv6 answer uses up most of the delivery's time.** `services/crm-service/src/lib/publicPost.ts:117`.
Both lookups must finish before the connection starts. *Run* with a local DNS server that ignores IPv6 questions: the IPv4 address was there after 2 ms, but the lookup took 7 seconds. That leaves 3 of the 10 seconds to connect and answer. If neither is answered, it takes 10 seconds.
*Scenario:* a customer whose DNS server drops IPv6 questions gets some events late or as `network: TIMEOUT`.
*Fix:* once IPv4 has answered, wait at most 1 second for IPv6, then call `resolver.cancel()`. Only addresses that arrived are checked and used, so this stays safe.

**4. Low: "redeliver" on a deleted webhook, and "test" on an inactive one, say it was queued.** `webhooks.ts:350,382`. *Read.*
Nothing is sent: the worker marks the row `FAILED`, `webhook inactive or deleted`. The page only says "queued". CAL-105 covers other routes that open deleted webhooks.
*Fix:* add `deletedAt: null` to redeliver, and answer 409 with an explanation if the webhook is inactive.

**5. Low: changes the tests don't notice.** 21 changes tried in a copy, against all tests of the changed service; 10 were caught, 11 not:

| Area | Change that still passes |
|---|---|
| `routes/webhooks.ts` | "test" or "redeliver" without `requireRole("ADMIN")`, because the test replaces the role check; redelivering a delivery of **another webhook**, another customer's included; "test" on a deleted webhook; logging the error's text |
| `lib/webhookEmit.ts` | the row saved under another organisation; logging the raw error |
| `lib/publicPost.ts` | no DNS time limit; an error whenever IPv4 fails, even with an IPv6 address; `http` allowed whenever `NODE_ENV` isn't `production`; a time limit of an hour |

The code is right in each case. The role and the other webhook's delivery matter most: without that filter, an admin who knows a delivery's id could send another customer's event to his own server.
*Fix:* a test with a `MEMBER`, one with a second organisation's delivery under the caller's own webhook, and one that checks `organizationId` on the row in `webhookEmit`.

## Older: starts to matter with CAL-088

**6. Medium, before CAL-088: "ended" and the report overwrite each other's result.** `services/calling-service/src/routes/webhook.ts:194-199` (status), `:253` (write), `:325` (prompt result).
An "ended" event without a reason counts as `COMPLETED`.
- *Run:* a report "customer did not answer", then "ended" without a reason: the call went from `NO_ANSWER` to `COMPLETED`. If the follow-up job hasn't run yet, for example behind a long campaign, the retry is lost and the page shows a finished call. This leads to fewer calls, never more.
- *Read:* in the usual order, "ended" first, the prompt comparison is settled as `CONNECTED`, and the report's real result (booked, refused, no answer) is ignored. The automatic choice of the best prompt then works with wrong numbers.
- *Read:* if "ended" already carries part of the transcript, that part is summarised and the full one never is.

I don't know which of these fields Vapi really sends with "ended"; check it in CAL-088's test call.
*Fix:* let only `end-of-call-report` set the result, settle the prompt and queue the job. If "ended" must be kept in case a report never comes, it should only fill in a call that is still `IN_PROGRESS`.

**7. High, before CAL-088, already filed (CAL-096): a spoken opt-out is saved only from live transcript messages.** *Read.*
For this diff it means: a call that ends as `VOICEMAIL` or `NO_ANSWER` is re-armed without anyone reading its transcript. If a person was wrongly taken for voicemail and said "stop calling me", they are called again.
*Fix, within CAL-096:* look for an opt-out in the final transcript **whatever the status**, and save it before the job is queued. The worker and the dial check then both respect it.

**8. Note: the plan's list of what starts is out of date.** `docs/plans/CAL-037-job-ids.md`, section 5, and `docker-compose.compact.yml:132`.
It says Gemini summaries stay off because `core` has no `LEAD_SERVICE_URL`. It has one now. So CAL-088 also starts one Gemini request per finished call with a transcript, after the plan and spend-cap checks, and each summary **overwrites the customer's own notes on the lead** (`services/lead-service/src/routes/internal.ts`, filed in CAL-177). The notes can't be brought back.
*Fix:* do the notes part of CAL-177 before CAL-088, and correct the plan.

## To do before CAL-088
1. CAL-096, with the point in finding 7.
2. CAL-174 (limits on embeddings and scorecards), as already planned.
3. Findings 2 and 6.
4. The notes part of CAL-177 (finding 8).

## Answers

**1. Resolver.**
- *Rebinding:* there is one lookup, and the connection gets exactly the addresses that were checked. If one address is private, all are refused.
- *One family failed (run):* the other is used. The failed one is never connected to, so nothing is missed.
- *CNAME (read):* the final addresses are judged, whatever the names in between.
- *Docker's DNS (read):* single-word names are refused before the lookup. Names with a dot, such as `redis.<network>`, resolve to private addresses and are refused. `/etc/hosts` is no longer read.
- *IPv4-mapped (run):* the resolver returns `::ffff:10.0.0.1` as it is. The address check allows only `2000::/3`, so it is refused.
- *Leftover queries:* they hold no thread and ended after 7 to 10 seconds with one DNS server.
- *`NODE_ENV`:* `production` in the compose file and all three images. `http` needs exactly `development`, and private addresses are refused there too.

**2. Buttons.** *Read:* only an admin, with the organisation from the verified session. Another customer's webhook gives 404 (*run*). A blocked or deleted organisation can't press, and the worker checks again. The customer reads a fixed text, an error code, or the first 1000 characters of their own server's answer; any member may read those, not only admins (older). If the row can't be marked `FAILED` after a refused `add`, the answer is 500 and the row stays `PENDING`.

**3. `webhookEmit`.** *Read:* it never runs in production today, because Resend's webhook fails until CAL-030. After that it runs only for opened and clicked emails that aren't cold email. The organisation comes from our own row for that email. The payload holds the event, the organisation's id, the recipient's address, Resend's message id and the time; no subject, link or text. These rows, addresses included, are kept until the organisation is deleted: decide on a limit in CAL-121.

**4. `callCompleted`.**

| Question | Result |
|---|---|
| "Ended" and then the report, both processed | Two jobs. One summary (a claim per call log) and one re-arm: the second finds the lead no longer `CALLED`, or no longer at that attempt. Retries are counted from attempts, not from jobs. *Read*; summary covered by a test |
| Same event repeated or late | Same job id, so ignored while the job is stored. After that the claim and the attempt number refuse it |
| Three attempts, after 1 and 2 minutes | Only a request that wasn't made is tried again. Nothing after the request can fail the job |
| Call after an opt-out | Not re-armed with `doNotCall`; the dial checks again inside the claim. Except finding 7 |
| Deleted organisation | No job and no transcript (a test notices); the worker checks again |
| Blocked organisation | Not called. A call that did take place is still summarised, on purpose (CAL-124) |
| Demo | Returns before the job (a test notices) |
| Outreach | Summarised, never re-armed: its attempt has another key |

**5. Logs and errors.** *Read:* the new lines hold an error name or filtered fields. A failed `callCompleted` add logs the whole error (older); the job holds three ids and no number.

**6. Tests.** See finding 5. The job ids, the three attempts, the closed organisation and the demo are covered well.

## What was run
- All tests of crm (275), notification (1997) and calling (730) in a copy, then the 21 changes above, one at a time.
- A Redis of my own on 127.0.0.1:54971 and local DNS servers with made-up answers. All stopped, and the copy deleted.
- Not run: the campaign-service and root tests, Postgres, real DNS, a browser.

## Summary for the human
Safe to merge. Pressing "test" or "redeliver" now really sends a signed message to the customer's own address, and I found no way to use it to look inside our network or at another customer. The follow-up after calls stays asleep until CAL-088. Before that, opt-outs must also be read from the final transcript, the two end-of-call events must stop overwriting each other, a Redis outage must not leave Vapi waiting, and summaries must stop replacing customers' own notes. Before email events are switched on (CAL-030), limit how much of the webhook queue one customer can use.

## After the review (main session)

- **2, 3, 4, 5, 6** fixed: 3 seconds for the queue in all three places, and a delivery reported as not queued isn't sent
  later; one second for IPv6; clear answers for a webhook that is off or deleted; tests for the role and for another
  webhook's delivery; only the report sets a call's result.
- **1** is in CAL-030, **7** in CAL-096, **8** in CAL-088.
