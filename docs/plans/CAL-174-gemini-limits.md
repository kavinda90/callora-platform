# CAL-174 — Every Gemini request is checked first and counted after

needs-approval: part 6 (question 1) and part 4 (question 2) · type: cost · covers: CAL-174, CAL-133, CAL-036 and the check part of CAL-085 · services: calling, campaign, lead,
notification; `shared/src`, `bundles/io` · before: CAL-088

## Spec

**Problem.** CLAUDE.md rule 4 asks for a quota and a spend-cap check before every request that costs money, and for the usage to be recorded after it. Of the
Gemini requests only `/internal/qualify` does this (`lead-service/src/lib/geminiGate.ts`, on `main` since PR #54). Once CAL-088 lets Vapi's results in, every
finished call starts more of them.

**User story.** As the owner of Callora, I want no customer to cost us more AI than their limits allow, without a live call or a search result suffering for it.

### Acceptance criteria
1. No Gemini request is made unless the organisation's token limit and spend cap were checked first. A check that can't be completed counts as a refusal.
2. The tokens of every answer are recorded, also above the limit and also when the answer can't be used.
3. One piece of work (a call's transcript, a night's scorecards, a test run, a lead search) reserves money once, not once per request.
4. A search during a live call answers within 2 seconds, found or not. A refusal is an empty result for the assistant, never an error.
5. A customer who pressed a button and is refused sees why. Background work is skipped, and other organisations' work goes on.
6. The same call is not embedded twice because Vapi reports it twice. A coaching digest that was emailed is not generated again by the weekly job.
7. Google Places results are recorded above the limit too, and a used-up limit refuses the search before Google is asked (CAL-133).
8. An opt-out in an email reply is recognised without Gemini when Gemini is refused or fails.
9. A Gemini request added later without the check fails a test.
10. Nothing new is called, emailed or charged.

**Out of scope:** the org-wide coaching digest (rest of CAL-085, starts emails), the soft checks in the gateway and cold email (CAL-180), models and prompts.

## Technical plan

### 0. Every Gemini request
Read, not run. Prices are from memory (flash-lite $0.10 in, $0.40 out, embeddings $0.15 per million tokens); check them before relying on them.

| Place | Runs when | In production today | After CAL-088 | Cost |
|---|---|---|---|---|
| calling `transcriptRag.ts` index | end-of-call report (`webhook.ts:314`), or the reindex route, which no page calls | never: the webhook gets 401 | every call with a transcript, up to 25 requests | 0.1 cent a call |
| same, search | the assistant's tool `find_similar_calls` (`callTools.ts:610`); the search box on Call config | search box only | also during calls | under 0.001 cent |
| calling `promptShadow.ts` | "Run shadow eval", 1 to 100 requests (page default 10) | on sandbox and demo transcripts | on real ones | 0.03 cent each |
| campaign `callScorecard.ts` | nightly 03:30 UTC, calls of the last 24 hours, at most 500 for all customers together | sandbox and demo calls | every call | 0.02 cent a call |
| campaign `coachingAnalyzer.ts` | Mondays 13:00 UTC per user with 10 or more calls; `POST /api/coaching/generate` | rarely | weekly per user | 0.1 cent |
| lead `leadScorer.ts` | each lead a search adds, up to 20; `POST /api/leads/:id/enrich`, which no page calls | yes | same | 0.01 cent a lead |
| lead `gemini.ts` `qualifyLead` | after a call; demo calls | demo only | needs `LEAD_SERVICE_URL` in `core` too | checked already |
| lead `gemini.ts` `generateSearchQueries`, `filterLeads` | nothing calls them | never | never | delete |
| lead and campaign `validateApiKeys.ts` | nothing imports them except a test | never | never | delete |
| notification `coldEmailAi.ts` opener | a cold email whose step asks for it | never: cold email is off | same | 0.01 cent |
| same, reply | an inbound reply with text | never: events don't arrive and have no text (CAL-030, CAL-031) | same | 0.02 cent |

Usage recorded today: qualification always; openers and replies only up to the limit; nothing for the rest. `chargeScoreTokens` exists, but nothing calls it.

**Two facts that shape the plan**
- **`io` can't reach billing.** `docker-compose.compact.yml` and `.tiny.yml` give `io` no `BILLING_SERVICE_URL`, and the default host `billing-service` doesn't exist there. A
  copied check would refuse every Gemini request in calling and notification. Cold email has the same address and lets everything through (CAL-180).
- **No plan has a token limit.** No code sets `maxGeminiTokensPerMonth` (not the admin page either) and null means no limit. Until someone sets it, the spend cap is the
  only limit that works ($100 a day and $1000 a month by default).

### 1. Approach
**One shared helper, and I sign off the change to `shared/src`.** Four services need the same rules, and a copy that drifts is a hole in a rule about money. It is a new
file; the only change to existing code is that `recordUsage` learns the kind `place`. It affects every service in that all are rebuilt; none behaves differently until it uses it.

`shared/src/quota/gemini.ts`:
```ts
reserveSpend(orgId, cents, { timeoutMs = 5000 }?): Promise<void>            // moved from geminiGate.ts
assertPlanLimitLeft(orgId, "GEMINI_TOKEN" | "PLACES"): Promise<void>        // moved, plus PLACES
reserveGemini(orgId, { requests = 1, timeoutMs }?): Promise<GeminiBudget>   // limit first, then the money
class GeminiBudget {                 // constructor not exported: only reserveGemini makes one
  next(): Promise<void>              // before each request; throws after `requests`, or once the limit is used up
  record(tokens: number): Promise<void>   // recordUsage; logs a failure, never throws
}
geminiTokens(result, sentText): number    // Google's count, otherwise characters / 4
refusalAnswer(err): { status: 429 | 503, error, explanation } | null        // for routes
```
**What is reserved.** Billing takes whole cents and can't give them back, so one cent pays for up to 25 requests: `ceil(requests / 25)`. By the table 25 requests cost less than
a cent (a digest is reserved alone). The limit is read again from the database before each further request; that is cheap, and stops work when the limit is reached midway.

A function that asks Gemini takes a `GeminiBudget`, so the compiler refuses a caller that has reserved nothing. The billing address is read per request, not on load.

**`bundles/io/src/index.ts`** gets one line before the server starts: `process.env.BILLING_SERVICE_URL ||= "http://localhost:" + PORT` (as `NOTIFICATION_SERVICE_URL` is set today).
No compose change. `coldEmailBilling.ts` **must keep** reading the address on load, which happens earlier: with a working address it would also start reporting cold
emails to Stripe, which starts charges. That belongs to CAL-180 and needs approval.

### 2. Each place
| Place | Reserved | Refused, or check not completed | Recorded |
|---|---|---|---|
| Transcript index | 1 cent a call | skipped, one log line, not retried | per piece, estimated: embeddings report no count |
| Search in a call | 1 cent a search, 1 second for the check, 2 for everything | empty result, the call goes on | estimated |
| Search box | 1 cent | 429 or 503 with an explanation | estimated |
| Shadow run | 1 to 4 cents, before the run is created | 429 or 503, no run. Limit reached midway: `FAILED`, `ai_limit_reached` | per answer |
| Scorecards | per customer and night, 1 cent per 25 calls | that customer's calls stay unscored for good (the job looks back 24 hours) | per answer |
| Coaching digest | 1 cent, only once there is something to analyse | digest `FAILED`, `ai_limit_reached`; the job goes to the next customer; the button gets 429 or 503 | per answer |
| Lead search | 5 cents before Google Places, then 1 for all scores | no search: 429 or 503. Only scores refused: today's score without Gemini | results and tokens |
| `/enrich` | 1 cent | score without Gemini, as when Gemini fails today | per answer |
| Qualification | 1 cent, as today | as today | as today |
| Opener | 1 cent per recipient (it is kept) | sent without an opener, as today | per answer |
| Reply | 1 cent | `OTHER`, or `UNSUBSCRIBE` by its words | per answer |

Record as soon as the answer arrives, before reading its text: `text()` throws for a blocked answer and `JSON.parse` for a bad one. `main` already does this for
`qualifyLead`; this branch has an older `gemini.ts`. An index run stops at the first failed piece instead of trying the other 24.

### 3. What can run twice
| Work | How | Costs | Here |
|---|---|---|---|
| Transcript index | Vapi repeats the report, or sends "ended" in a second event with the transcript | 0.1 cent each time | stop if the call has embeddings; reindex passes `{ again: true }`. Two at the same moment still double |
| Scorecards | the job is restarted | nothing: scored calls are skipped, except the one in progress | none |
| Weekly digest | restarted, or run again | one request per user; `EMAILED` becomes `READY`. No second email: `emailedAt` is checked | skip users whose digest has `emailedAt` |
| `POST /coaching/generate`, `/enrich`, search box | pressed again; no limit but the request rate | small | the spend cap ends it |
| Shadow run | two clicks make two runs; a restart leaves one `RUNNING`, never resumed | up to 3 cents a run | none |
| Lead scores | one per lead added; known numbers are skipped | nothing | none |
| Opener | a crash before it is saved; outreach emails don't keep it | 0.01 cent | none |
| Reply | one job id per reply; a retry after an error asks again | 0.02 cent | none |

### 4. Worth running at launch?
- **Transcript index and search: switch off** (question 1). It finds almost nothing by design. The outcome is saved the moment a call ends, before it is qualified and long before a
  deal is won, and nothing updates it, while the assistant and the search box both look for `WON` by default. It is also the largest number of requests per call, a pause in a
  live call, and a second copy of what people said. The model `text-embedding-004` may have been retired by Google; failures only give a log line, so nobody would notice.
  A customer would notice one thing: the search box on Call config, so hide it with the switch.
- **Scorecards: keep.** The website sells them, and they cost 0.02 cent.
- **Coaching, shadow runs, lead scores: keep.** Cheap, and visible to customers. Lead scores also set the order of calls.
- **Openers and replies:** already off.

### 5. What changes for customers
- A lead search, shadow run, digest or transcript search is refused at the spend cap, and also while billing is down. Today none of them is.
- Above a token or Places limit, if a plan has one: the search is refused before it is made. Today Google is paid and the customer gets an error without the leads.
- Reservations use up the spend cap a little faster: about 6 cents a lead search, 1 to 3 cents a finished call.
- Recorded tokens show on the admin page. They are never invoiced: Stripe gets call minutes, qualified leads, numbers and cold emails only.

### 6. Changes by owner
1. **backend-dev, shared** (`shared/src/quota/gemini.ts`, `recordUsage` in `quota/index.ts`, one export in `shared/src/index.ts`, `bundles/io/src/index.ts`), **qa**
   (`tests/_stubs/callora-shared.ts`: versions that allow everything; `tests/gemini-shared.test.ts`, `tests/gemini-guard.test.ts`). Nothing uses it yet.
2. **backend-dev, campaign-service:** `callScorecard.ts` (takes a budget), `scorecardWorker.ts` (group by customer), `coachingAnalyzer.ts` (reserve just before `generateInsights`),
   `coachingDigestWorker.ts`, `routes/coaching.ts`; delete `lib/validateApiKeys.ts`.
3. **backend-dev, calling-service:** `transcriptRag.ts`, `promptShadow.ts`, `routes/callConfig.ts`. In `transcriptRag.ts`, `searchTranscripts` (for the page) throws on a refusal;
   `findSimilarChunks` wraps it with the 2 seconds and returns `[]`, so `callTools.ts` and `webhook.ts` stay as they are.
4. **backend-dev, lead-service:** `/internal/qualify` uses the shared helper and `lib/geminiGate.ts` goes. `/internal/scrape`: Places limit and 5 cents before the search, one budget
   for the scores. `leadScorer.ts` takes the budget or null. `places.ts` records with `recordUsage`. Delete the two unused methods, `chargeScoreTokens` and `lib/validateApiKeys.ts`.
5. **backend-dev, notification-service:** `coldEmailAi.ts`: both functions reserve for themselves. When Gemini is refused or fails, a short list of opt-out words decides
   `UNSUBSCRIBE`; a false match only means one email fewer. Not `coldEmailBilling.ts`.
6. **After question 1**, two PRs. **frontend-dev:** hide the search box on Call config. **backend-dev, calling-service:** `TRANSCRIPT_SEARCH_ENABLED: boolean = false` in
   `lib/transcriptSearch.ts`, a constant like `marketingSwitches.ts` in notification: no index, no search, and `find_similar_calls` is no longer in `VAPI_TOOLS`.

Each PR takes its places off the guard's list of known gaps. PRs 2 and 4 also take `validateApiKeys.ts` out of `tests/blocked-org-guard.test.ts`.

### 7. Schema
None. No migration, dependency, setting or compose change.

### 8. Cross-cutting checks
- **Tenant:** the organisation comes from the login, or from the lead's row, never from Vapi's event. The search query keeps its `organizationId` filter.
- **`getSecret()`:** unchanged. **Quota and spend cap:** this item. **DNC, consent:** nothing is dialled. **Webhooks:** unchanged. **Audit log:** nothing changed by an admin.
- **Logs:** the organisation's id and the error's code only, never a transcript, a query or Google's text (CAL-092).

### 9. Tests
"Today" marks those that fail on today's code.
- **Shared (1):** cap reached, billing unreachable, slow, or answering 500: all refuse. No subscription refuses. 26 requests reserve 2 cents. `next()` stops at the limit and
  after `requests`. `record` counts above the limit and never throws. The billing address is read per request. Organisation B's used-up limit doesn't stop A.
- **Every place (2 to 5), today:** with the check refused, and separately failing, Gemini gets **no** request; with it passed, the tokens are recorded, also for an unreadable answer.
- **Campaign:** 30 calls reserve once, 2 cents (today). Customer A refused, B still scored (today). Too few calls: nothing reserved. Digest already emailed: no request (today).
  The org-wide digest still sends nothing.
- **Calling:** 25 pieces reserve 1 cent (today). The same report twice embeds once (today). Billing or Gemini hanging: the tool answers `[]` within 2 seconds (today). No shadow run is
  left behind when refused (today). A search returns nothing of organisation B.
- **Lead:** Places limit used up: no request to Google (today). Results that pass the limit are recorded and returned (today). 20 leads reserve once for scores (today). The
  existing `qualifyGate.test.ts` passes unchanged.
- **Notification:** "please remove me" with Gemini refused is `UNSUBSCRIBE` and suppressed (today); an ordinary reply is `OTHER`.
- **Part 6:** the constant is false, nothing is embedded, and the tool isn't offered.
- **Guard (`tests/gemini-guard.test.ts`)**, on the syntax tree as `no-kept-vendor-keys.test.ts` does. It finds every call of `generateContent`, `generateContentStream`, `embedContent`,
  `batchEmbedContents`, `sendMessage` and `sendMessageStream`, every import of a Google AI library and every `generativelanguage.googleapis.com`, in services, bundles, shared and frontend.
  In the same function `next()` must come earlier and `record()` must exist. Known gaps are listed by file and function; a gap that is gone must leave the list. **Reliable** for a new
  file, function or library import. **Not** for a request hidden behind a variable, or a `next()` in a branch that doesn't run; the tests per place cover those.

### 10. Risks and rollback
- **Everything in `io` is refused**, silently, if the billing address is wrong. The largest risk: failing closed looks like "no results". PR 1 therefore has a test that loads the `io`
  bundle and checks the address. After deploying, start a shadow run and look for "spend-cap check could not be completed".
- **A customer at the cap** can't search for leads until the next day. Intended; an admin can raise the cap.
- **Tests that mock `@callora/shared` by hand** lack the new functions and fail. Add them there, don't loosen the check.
- **Rollback:** revert 2 to 5 one by one, 1 last. If 6 is reverted, 3 must stay.

### 11. Order
| PR | From | Needs |
|---|---|---|
| 1 shared, `io` line, guard | `main` now | — |
| 2 campaign, 3 calling, 5 notification | `main`, in parallel | 1. The files are the same on `main` and in #50, #53 and #55 |
| 4 lead | `main` | 1. and question 2. #55 has an older `gemini.ts`, but merges into `main` without a conflict (tried) |
| 6a frontend, then 6b calling | `main` | question 1; 6b also 3 |

None needs #50; it also changes `quota/index.ts`, `shared/src/index.ts` and the `io` bundle, so expect a small conflict. PRs 1, 2, 3 and 5 can be merged under D-010. CAL-088 waits for 1 to 4.

### 12. Questions for Kavinda
1. **May transcript search be switched off at launch (part 6)?** *Recommended: yes.* It finds almost nothing today. To bring it back: save the outcome when a deal is won, check the model.
2. **May lead searches and AI features stop while our billing service is down?** *Recommended: yes*, as for call summaries. The same question is open for calls in CAL-180.
3. **Should plans get a monthly token limit?** *Recommended: not now.* The spend cap already limits the cost; set it from real usage after a month.

### 13. For the product-owner to file
- Scorecards: at most 500 calls a night for all customers together, in no order, so one busy customer can use it up; the rest are never scored.
- Cold email in `io` can't reach billing: its spend cap is never checked and its usage never reported. Add to CAL-180, before cold email is switched on. Fixing it starts charges.
- `POST /internal/scrape` accepts any `maxResults`; harmless while Google returns 20.
- Check that `text-embedding-004` and `gemini-2.5-flash-lite` still exist (the second is used everywhere else).
- Add to CAL-069 or CAL-180: `BILLING_SERVICE_URL` for `io` in the compose files, once cold email charges are approved.

## Log
- 2026-12-25 architect: spec and technical plan written, by reading only; `shared/src` change signed off
- 2026-12-26 main session: plan accepted. Part 1 is built on `cal-174-shared`, from `main`; it merges only if #50 keeps merging without a conflict. Parts 4 and 6 wait for questions 2 and 1
- 2026-12-26 backend-dev, main session: parts 1, 2, 3 and 5 built on `cal-174-shared` as one PR, with the refusal messages on the coaching and Call config pages. The opt-out words overrule Gemini. The live search gives up after 1.8 seconds
- 2026-12-26 Kavinda: questions 1 and 2 answered yes (D-016)
- 2026-12-26 backend-dev, main session: parts 4 and 6 built on `cal-174b-lead-search`. Beyond the plan: `maxResults` is held to 1 to 20, the scrape body takes strings only, the search box's component is removed rather than hidden, and the guard's list of gaps is empty
