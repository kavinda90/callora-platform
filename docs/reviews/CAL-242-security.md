# CAL-242 security review: weak secrets show at deploy time

Branch `cal-242-secret-strength` (PR #130), commit 4f27d39 against `cal-241-edit-saved-text`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. The code opens no unauthenticated path and logs no secret. Finding 1 is a wrong statement in the plan and the deploy guide; correct it before anyone deploys with them.

*Run* means the tests, a small script, or tests in a temporary copy with single lines changed. *Read* means by reading only.

## Findings

### 1. Medium, text new, behaviour older: without `VAPI_WEBHOOK_SECRET`, `io` doesn't start
`docs/plans/CAL-242-secret-strength.md:3` says that without it "Vapi's reports are refused". In fact `services/calling-service/src/lib/env.ts:24` throws while `io` is still loading (*run* for that file in production mode; *read* that `bundles/io/src/index.ts` loads it through `app.ts` and `routes/webhook.ts:22`). `docs/ops/DEPLOY_PROD.md:128-129` speaks of a "filled-in" value, as if empty were fine, the guide lists Vapi under "Optional now", and `.env.production.example:60` leaves it empty.
*What happens:* someone follows the guide and leaves it empty. `io` keeps restarting, so there is no billing, no Stripe webhook, no email and no calls, while the deploy reports success because it asks only `edge`. Nothing is opened: it fails closed. CAL-199 knows this only for `docker-compose.tiny.yml`, which doesn't pass the setting at all.
*Fix:* correct the plan. In the guide, move `VAPI_WEBHOOK_SECRET` to the mandatory settings and add it to the `openssl rand -hex 32` lines, also because a short value now stops `io` too. Better still, `${VAPI_WEBHOOK_SECRET:?...}` in the compose files, so that the deploy stops before anything is replaced.

### 2. Medium, older, not in this diff: a report with real businesses' contact details is public
`docs/reports/leads-report.md`, linked from `docs/README.md:19`, holds names, phone numbers, email addresses and call summaries of real businesses.
*Fix:* delete the file and the link. Git's history keeps it; whether to clean that is a human's decision.

### 3. Low: a server address and login name are left outside the docs, and one login name in them
- `docs/ops/DEPLOY_PROD.md:29` still names the login, three lines above its placeholder. The plan says login names are out.
- `Jenkinsfile:8-9`, `:167`, `:172`, `:186` and `:213` have the old server's address and login, and still describe a deploy to it.
- `.github/workflows/deploy.yml:11-12` gives the address and login as examples in a comment.

*Fix:* use the placeholder in the guide; delete `Jenkinsfile`, since the pointer in `RUNBOOK.md` says Jenkins is no longer used; change the comment together with the health check, since that file needs a human's yes.

### 4. Low: the guide doesn't say how to see whether the pepper may still be replaced
`docs/ops/DEPLOY_PROD.md:136-138`. The rule is right, but the reader must guess how to check it. A wrong guess means that people who opted out can be called.
*Fix:* name the two tables that must be empty, the do-not-call entries (platform-wide ones included) and the API keys, with a read-only count for each. Say that if either has rows, the pepper stays, weak or not.

### 5. Low: the guard doesn't see a request function under another name
`tests/blocked-org-guard.test.ts:15-16`. A new file with `const send = https.request; send(...)` passes (*run*). The two files written that way, `services/crm-service/src/lib/publicPost.ts:95` and `services/lead-service/src/lib/publicPage.ts:32`, are covered through their callers, so no sender is missed today.
*Fix:* also match `https?.request` without the bracket and list these two files, or name the gap in the comment.

## The five questions

1. **Missing or weak secrets.** Without `INTERNAL_SERVICE_TOKEN`, `:?` in the compact and tiny compose files stops the deploy before the migration (*read*). `requireInternalAuth` and `core` let requests through when the token is empty, as before; production can't reach that state through these files. A weak token ends all three bundles before they listen. The old containers are already replaced by then, so the site is down until the value is fixed: the guide rightly says to check first. For the webhook secret see finding 1. Signature checks are unchanged.
2. **Pepper.** Reporting only is right: a changed pepper silently loses opt-outs, which is worse than a weak one. API keys are long random values and don't depend on it. The log lines hold only the setting's name and a fixed reason, never the value (*read*, and *run* by the tests).
3. **Guard.** The three entries hold. `vapi.ts` checks in `prepareDial`, before the only `createCall`; `emailMarketing.ts` checks before the spend cap and the only `sendEmail`; `send.ts` sends only our own templates. Removing the check from either of the first two fails the test, and so does a second sender in `emailMarketing.ts` or `send.ts` (*run*). The new comment removal hides nothing: in every service file the scan finds the same number of places with and without it (*run*).
4. **Deploy guide.** Correct apart from findings 1, 3 and 4. The pepper is used only for do-not-call numbers and API keys, as it says.
5. **Private details.** No server address is left in `docs/`, `README.md` or `CLAUDE.md`, `docs/history/` included. The rest is in findings 2 and 3.

## Not checked

- No container was started and no deploy tried. No `.env` file was read, so whether the server's present values pass is unknown.
- Whether the old server still runs, and what Git's history holds.
- Only four root test files were run (66 tests, all pass), not the whole suite; the backend CI jobs were still running.
- On GitHub the PR's base is `main`, so merging it also merges the branches below it. Those were not reviewed here.

## Summary

The change does what it should: a guessable internal token or webhook secret now stops the start, a weak pepper is only reported, and nothing is opened or logged. Correct the statement about a missing `VAPI_WEBHOOK_SECRET` before the first deploy, because following the guide as written can leave billing, email and calls down behind a deploy that reports success. Please also remove the old leads report, which shows real businesses' contact details in a public repository.

## After the review (main session)
1. The compose files stop the deploy without `VAPI_WEBHOOK_SECRET`, `docker-compose.tiny.yml` now passes it to `io`, and the guide lists it as mandatory. The plan is corrected.
2. Open: a human decides about the report and Git's history.
3. The guide no longer names the login. `Jenkinsfile` and the comment in `deploy.yml` wait for a human's yes.
4. The guide has the query that shows whether the pepper may still be replaced.
5. The gap is named in the test.

**2026-12-27, after D-023:** findings 2 and 3 are closed: the report and `Jenkinsfile` are deleted, `deploy.yml` names no server and checks all three containers. Git's history is unchanged.
