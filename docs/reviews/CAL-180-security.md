# CAL-180 security review: nothing that costs money starts while the spending check fails

Branch `cal-180-cap-fail-closed`, commit 1aaa2aa against `origin/main`. Reviewer: security-reviewer, 2026-12-26.
Goal: D-016, item 1. No separate plan: the backlog row and the commit describe it.

**Verdict:** PASS WITH NOTES. No call, search or cold email gets out without the check. In production, though, a campaign start isn't refused, it only
makes no calls (finding 1), so the backlog's "Done" row says more than is true there.

*Run* means the real code on loopback, with billing away. *Read* means by reading only.

## Findings

### 1. Medium: in production a campaign can still be started during an outage
`bundles/edge/src/index.ts:379` (`/api/campaigns`), `services/campaign-service/src/routes/campaigns.ts:407`. *Read.* The gateway's `spendCap` is only in
`services/api-gateway`, which only `docker-compose.yml` uses. The production gateway, `bundles/edge`, never had it, and campaign-service's start doesn't
check either. So Start answers "success" during an outage. Each call is then refused by calling-service, so nothing is spent. The run tries again every
30 seconds, and stops after 20 rounds that handled nothing. If billing returns before that, the calls begin without another press. The same on main.
The new free paths have no effect in production either; creating, importing and cancelling already work there.
*Fix:* call `reserveSpend` in `enqueueCampaignCalls` just before `startCampaignRun`, and answer with `refusalAnswer`. Then drop the gateway's reservation
for campaigns, or the development stack takes it twice. Otherwise, correct the backlog row and file the rest.

### 2. Low: outreach emails that can't be paid for can hold up everyone's outreach
`services/notification-service/src/workers/coldSendAdhoc.ts:221-223`. *Read.* Both "couldn't check" and "cap reached" are tried again after 5 minutes, for
good. The tick takes 250 people a minute, oldest first, for all customers, so about 1,250 such people of one customer at the cap fill every tick, and
other customers' outreach emails and calls come late. In the `io` bundle this is new: until now the check there never reached billing, so the cap was never
"reached". Cold email is switched off, so nobody is affected today.
*Fix:* at the cap, pause the sequence, as cold email does (`coldSendWorker.ts:334-337`). For a failed check use `retry: "later"` (30 minutes).

## Answers

1. **Free paths.** *Run:* the real middleware, Express routers and proxy, with campaign-service's list of routes behind them, and 30,000 odd paths. None
   reached start, search or follow-ups. Gateway and service take the path apart in the same way. Only POST is checked, and nothing that costs money uses
   another method. *Read:* creating writes a draft. Importing writes leads and `READY`, which nothing starts by itself, and ends a run in progress.
   Cancelling writes `CANCELLED`, which the worker reads before each call. None of the three queues a job, sends a webhook or asks a vendor.
2. **Who checks what.** See the table.
3. **What must not stop.** *Read:* cancelling, pausing sequences, do-not-call entries, the Blacklist, unsubscribe links and the webhooks of Vapi, Stripe,
   Resend and GHL don't pass the check. Saving a lead's intent (`POST /api/leads/:id/intent`) costs nothing but is refused, in the development stack only.
4. **Cold email.** All three callers handle the error. *Run:* a cold recipient is tried again in 30 minutes and an outreach recipient in 5, with no claim,
   row or unit used, and nothing sent. The test send answers 500. Logs hold ids and a fixed reason, no address. The usage report's address is
   unchanged in the `io` bundle, because the module is still loaded before the variable is set (CAL-220).

| Action | Check | If it fails |
|---|---|---|
| Every call: campaign, follow-up, demo, outreach | `reserveSpend` in calling-service `services/vapi.ts:240` | refused |
| Lead search | `reserveSpend` in lead-service `routes/internal.ts:213` | refused |
| Gemini: scoring, scorecards, coaching, prompt tests, transcripts, openers, replies | `reserveGemini` | not asked |
| Postponed calls | `campaign-service/src/workers/sweep.ts:84` | not started |
| Cold and outreach email, test sends | `assertColdEmailSpendCap` | not sent (this branch) |
| Campaign start in production | none | started, calls refused (finding 1) |
| Email campaigns and automations | monthly quota only | goes on; as on main, CAL-128 |
| Buying a phone number | none | goes on; as on main |

Off-limits files: none changed. No migrations, dependencies, secrets or new personal data. The organisation still comes from the verified login.
*Run:* the tests of api-gateway (22), notification-service (2,225) and the root (1,514) pass, and both services typecheck.

## Summary

The branch does what it says where it applies: a failed check now refuses instead of letting things through, cancelling always works, and nobody is
emailed or lost because of an outage. Money is safe in production too, because each call and each search is checked where it is made. What is missing is a clear
refusal when someone presses Start in production. Add it now or correct the backlog row. The second note must be fixed before cold email is switched on.

## After the review (main session)
1. Fixed: campaign-service reserves $1 from the cap before a run starts and answers 429 or 503 with a reason, in both setups. The gateway of the development stack no longer checks `/api/campaigns`, so `FREE_CAMPAIGN_PATHS` is gone.
2. Fixed: at the cap an outreach sequence is paused (`WORK_PAUSED_SPEND_CAP`); a failed check is tried again in 30 minutes.

## Re-review
Commit 318cb17, same reviewer, 2026-12-26. **Verdict:** PASS WITH NOTES. Both findings are fixed and nothing blocks merging.

- **`/api/campaigns` without the gateway's check.** *Read:* every route there that can cost money has its own check, in both setups: start (`campaigns.ts:412`),
  a search (lead-service `routes/internal.ts:213`, before Google is asked), and each follow-up call (calling-service `services/vapi.ts:240`). The rest costs nothing.
- **Start.** *Run* (the branch's tests): at the cap, on a 500 and with billing away it answers 429 or 503 with a reason, the campaign keeps its status and no
  job is queued. Two clicks still give one run, because the status is changed in one step after the check. *Read:* the campaign's owner and
  "already running" are checked before anything is reserved.
- **Pausing outreach.** *Run:* the cap is asked once, nothing is sent, one audit row. *Read:* only that running sequence of that organisation is paused. People
  keep their place, and replies and opt-outs still work. Its call steps wait too, but a cap with no room for an email has none for a call.
- **Texts.** Fixed sentences, no amounts, addresses or internal errors. The page shows them.

Notes, both Low, neither blocks:
1. *Read.* **A start now takes $1 from the cap in production**, on top of 50 cents per call, and it is never given back. Two clicks at once, or a queue that is
   away, take it for nothing. Main did this only in the development stack and for postponed calls. *Fix, if unwanted:* a smaller `SPEND_CAP_CAMPAIGN_RUN_CENTS`;
   1 cent is enough to learn whether the cap is reached.
2. *Read.* **Outreach call steps at the cap have the problem of finding 2**, as on main: a 429 `spend_cap_exceeded` is retried every 5 minutes for good
   (`outreachOrchestratorWorker.ts:134-136`). Sequences with only calls run while cold email is off, so this one can happen today. *Fix:* pause with
   `WORK_PAUSED_SPEND_CAP`, as the trial call cap does one line above.

*Run:* api-gateway (9), campaign-service (438), notification-service (2,226) and the root (1,514) pass, and the three services typecheck.

## After the re-review (main session)
Note 2 is fixed as suggested: a call step refused at the cap pauses its outreach sequence. Note 1 stays: postponed runs already reserve the same amount.
