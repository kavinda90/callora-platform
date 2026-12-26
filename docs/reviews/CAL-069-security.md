# CAL-069 security review: production settings

- **Reviewed:** commit `4926ad7` on `cal-069-production-settings`, against `origin/main` (`e5ef236`). 2026-12-26.
- **Verdict:** FAIL

Finding 1 must be fixed before the merge. Finding 2 needs a fix or a new decision by the owner, because D-018 rests on it.
The token, the bundle settings, the do-not-call pepper and the Stripe change are sound.

## New problems

### 1. High: the documented encryption key doesn't work, so vendor keys still can't be saved

`docs/ops/DEPLOY_PROD.md:122`, `docs/plans/CAL-069-production-settings.md` (Deploy, step 1), `.env.production.example:38`

- **Wrong:** all three say `SECRETS_ENCRYPTION_KEY` is `openssl rand -hex 32`. `shared/src/secrets/crypto.ts:18` reads it as base64 and
  needs 32 bytes. 64 hex characters decode to 48.
- **Run:** with a hex key, `encryptSecret` throws "must decode to 32 bytes, got 48". With `openssl rand -base64 32` it works.
- **Scenario:** the owner follows the guide. The `:?` check passes, the deploy is healthy, and saving a key in the admin page answers 500: the
  fault this item was made to fix. The plan's "keep any that exist" also keeps a hex key made from the old guide. It fails safely: nothing leaks.
- **Fix:** write `openssl rand -base64 32` in all three places, and say that an existing hex key must be replaced (nothing can have been saved with it).
  Make edge refuse to start when the key doesn't decode to 32 bytes, and test the documented form.

### 2. High: this enables calls that no spend cap limits in production

`bundles/edge/src/index.ts` (`/api/campaigns`, `/api/demo`), `services/campaign-service/src/routes/campaigns.ts` (`enqueueCampaignCalls`),
`services/campaign-service/src/workers/campaignWorker.ts`

- **Wrong:** the spend-cap check exists only in the standalone gateway (`services/api-gateway/src/index.ts:261-290`), which production doesn't use. The
  edge bundle never mounts it. The start route, the worker, the demo route and calling-service's claim check the call quota, not the cap. Only
  postponed calls that start by themselves are checked (`sweep.ts:85`).
- **Older gap, new effect:** the gap is noted in CAL-090. Until now the missing pepper refused every call and the worker's Vapi check failed every
  campaign. This change removes both. D-018 approved calls "within plan limits, spend caps and the do-not-call checks", and D-016 item 1 says calls
  are refused while the spending check fails. Neither holds here.
- **Scenario:** a customer at the daily cap makes demo calls or presses Start. Vapi is asked for each call until the monthly quota ends.
- **Limits today (read):** a call needs an active number of the organisation, and a campaign call needs consent (finding 3), so few calls can go out yet.
- **Fix:** use `reserveSpend` (already in `@callora/shared`, refuses when billing is down) before `startCampaignRun` and before the demo call, with tests.
  Otherwise ask the owner again, with this fact.

### 3. Medium: campaign calls still won't work, and pressing Start uses up the leads

`services/calling-service/src/services/vapi.ts` (`preflight`, `resolveOutboundNumberId`), plan and D-018

- **Wrong:** no route or screen records consent (CAL-095), so each imported or found lead is refused with 451 and set to `SKIPPED_NO_CONSENT`.
  New organisations also have no number: `CALLING_SERVICE_URL` is left out on purpose, so none is bought.
- **Scenario:** before, a campaign became FAILED and its leads stayed as they were. Now a customer presses Start, every lead is marked skipped, and the
  campaign says COMPLETED with no calls made.
- **Fix:** no weaker check. Correct the plan and D-018, and refuse Start with a clear message while no lead has consent, or do CAL-095 first.

### 4. Medium: the template still switches the stored keys off

`.env.production.example:110`, `docker-compose.compact.yml:81,128,175`, `docs/ops/DEPLOY_PROD.md:108`

- **Wrong:** the guide says to copy the template, which has `SECRETS_BACKEND=env`. That beats the new default `db`. The template also lacks
  `DNC_HASH_PEPPER` and `INTERNAL_SERVICE_TOKEN`; the `:?` form catches those.
- **Run:** `docker compose config` with that line gives `SECRETS_BACKEND=env` in all three bundles.
- **Scenario:** a leaked Vapi key is replaced in the admin page, which shows it as saved. Every service keeps using the old one from `.env`.
- **Fix:** set `db` in the template, add the two names, and tell the owner to check that line in the server's existing `.env`.

### 5. Low: "a key saved in the admin page wins" is not true for all of them

`docs/ops/DEPLOY_PROD.md:131`; `services/calling-service/src/routes/webhook.ts:23`, `services/calling-service/src/services/numberProvisioner.ts:47`,
`services/calling-service/src/services/trialCap.ts:3`

- **Wrong:** the admin page offers `VAPI_WEBHOOK_SECRET`, `NUMBER_PROVISIONING_MODE` and `TRIAL_CALL_CAP`, but the code reads them only from the environment.
- **Scenario:** the webhook secret is changed at Vapi and in the admin page. Every call result is then refused.
- **Fix:** name the exceptions in the guide; later read them from the store or remove them from the page.

### 6. Low: a missing Vapi key looks like a customer's limit

`services/campaign-service/src/workers/campaignWorker.ts` (`key_unavailable`), `services/calling-service/src/services/vapiClient.ts` (`requireKey`)

- **What happens:** no claim, no unit, no call, and leads stay untouched. The campaign becomes `PAUSED_QUOTA` and nothing restarts it. This holds only when the
  organisation has a number; without one, the answer is `number_not_provisioned` and the run ends as STOPPED after 20 empty rounds.
- **Scenario:** `requireKey` treats any error as "no key". With the `db` backend, one failed database read pauses a campaign until someone presses
  Start, and we only get a `console.warn`.
- **Fix:** report it with `reportError`, and try again later when the read failed for another reason than "not found".

### 7. Low: `LEAD_SERVICE_URL` also starts an email

`services/campaign-service/src/workers/callCompletedWorker.ts` (`sendQualifiedLeadEmail`)

- **What starts:** lead searches (Google, Gemini); one Gemini request per finished call with a transcript, demo calls included; and one email to an
  administrator of the customer for each lead scored 60 or more, if SMTP is set. Searches and Gemini do check limits and the spend cap, and refuse
  if billing is down. The email is sent once per call.
- **Why it matters:** D-018 says "Emails stay off". That is true for campaigns and cold email, not for this one.
- **Fix:** tell the owner, and correct the decision or hold the email back.

## Older problems

- **Medium: `io` can't start from `docker-compose.tiny.yml`.** It sets no `VAPI_WEBHOOK_SECRET`. **Run:** exit code 1, "calling-service refuses to
  boot". Not in CAL-199. Production uses the compact file, so this doesn't affect it. Fix: pass it with `:?`.
- **Medium: `core` and `edge` don't check the token** (CAL-082). **Run**, token set and none sent: `core` handles `/internal/scrape`, `/internal/qualify`
  and `/internal/ghl/*`; `edge` handles `/internal/rate-limit`. Any container on the network can spend a named customer's search allowance.
  `Caddyfile:77` serves `mmwss-web`, an app outside this repository; if it shares this network, it can too. Fix: `requireInternalAuth` there.
- **Medium, legal: demo calls have no calling-hours check** (`services/calling-service/src/routes/demo.ts:138`). The customer types any number and consent is
  assumed. The missing pepper blocked these calls until now. CAL-090 names only follow-up and outreach calls. Fix: the campaign worker's window check.

## Checked and found sound

| Question | Result |
|---|---|
| Settings per bundle | Rendered with the `prod` overlay: `PLATFORM_JWT_SECRET` only on `edge`; `core` has no Vapi key; the frontend gets none of the new secrets. `core`'s Stripe key is the one addition, approved. All three bundles can read the stored keys, which the `db` backend needs |
| `:?` | An empty value stops compose (run). In `deploy.yml` that is before the migration and before any container changes |
| Where the token goes | Read every request: only to our own service addresses, never a vendor or a customer's URL. Not in any log of the booted bundles (run); Caddy's log filter removes it |
| Requests without it | None in services, shared or bundles. The test doesn't read `frontend/`, where two requests go to hosts that don't exist in production, as before |
| `/internal` from outside | Caddy passes only `/api/*` to `edge`. On `edge`, `../` and `%2f` forms never reached an internal route (run). On `io`, calls without the token get 401, also billing's and notification's routes |
| Pepper | No version in git had a fallback: without it the code threw, so nothing stored can stop matching. If the live database has rows in `DNCEntry` or `PublicApiKey`, find the value they were made with first |
| Checks before a call | Removing the worker's check skips none: do-not-call, consent and quota run in calling-service, the last two opt-out and quota steps inside the claim; the window runs in the worker. The spend cap is finding 2 |
| crm-service's Stripe key | Allow-list of one name, access logged, new client each time. The export returns only `stripe-fetch-failed` |
| `getSecretSync` under `db` | No callers. `edge`, `core` and `io` start with the compact settings (run, no database) |

**Tests run:** campaign-service 407, crm-service 266, and the four related root files 51: all pass. The bundles ran with fake values, outside connections
blocked and no database, so nothing here was tested against real data.

**Deploy note:** roll all bundles together, as the plan says. For the seconds in between, an old `core` or `edge` gets 401 from the new `io`: calls are
tried again, but a sign-up or password email sent then is lost.

## Summary for the owner

The new settings are placed correctly and the internal token doesn't leak, but this shouldn't be merged yet. The guide tells you to make an encryption
key in a format the app can't read, so saving vendor keys in the admin page would still fail. You also approved calls "within spend caps", and in
production the Start button and demo calls don't check the spend cap, only the monthly call limit. Campaign calls won't really work after
this either: nothing records consent yet, so every lead would be skipped. The first problem is a small text fix; the second needs a small code change or your
new decision.
