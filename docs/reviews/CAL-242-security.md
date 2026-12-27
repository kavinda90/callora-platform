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

## Deploy check (2026-12-27)

Commit 8bc4ec0, `git diff cal-074-vendor-keys...cal-242-deploy-check`. Reviewer: security-reviewer.

**Verdict:** FAIL, because of finding 1: the health check itself is right, but the script may never reach it, and the deploy then still reports success. The fix is one line. The cause is older than this branch.

*Run* means the script from `COMPOSE=` to its end, taken from `deploy.yml` and run through `bash -s` with stand-ins for `docker` and `sleep`. *Read* means by reading only.

### Findings

**1. High, older line, defeats this change: the migration step can swallow the rest of the script.** `.github/workflows/deploy.yml:169-170`
`bash -s` reads the script from standard input, and `docker compose run` keeps that input open by default (`--interactive`, "default true" in the help of version 2.33.1). What it reads is then missing for bash. With a stand-in that reads its input, the script ended after the migration with exit code 0: `up` was never called, nor was any container inspected (*run*).
*What happens:* the migration is applied, the old containers go on running against the changed database, and GitHub shows a green deploy. Not tried with the real `docker compose`.
*Fix:* end the command at `:170` with `</dev/null`. With that, the same stand-in reaches `up`, and an unhealthy container fails the deploy (*run*). As a second guard, let the workflow step fail unless the output contains the last line, "Deploy complete".

**2. Medium, older: a broken line in the server's settings file is printed in public.** `.github/workflows/deploy.yml:169`, `:173`, `:190`
When `docker compose` can't parse a line of the settings file, its error can quote that whole line (*run* with an invented file, version 2.33.1). GitHub masks only its own secrets, not the server's. A long secret that was pasted over two lines would show its second half.
*Fix:* before the first `$COMPOSE` command, run `$COMPOSE config --quiet >/dev/null 2>&1`, and on failure print only a fixed text that says to run it on the server.

**3. Low, older: a failed migration can print a customer's data.** `.github/workflows/deploy.yml:169-170`
Prisma prints the database's error, and for a violated unique rule PostgreSQL's detail can hold the value, such as an email address (*read*, from how the two work). No customers exist yet, so fix it before go-live.
*Fix:* write the output to a file on the server that only its owner can read, and print only success or failure and Prisma's error code (`P` and four digits).

**4. Low: healthy once is enough.** `.github/workflows/deploy.yml:178-187`
The loop ends at the first round in which all three are healthy. The workers start after the server listens (`bundles/core/src/index.ts:82-112`, `bundles/io/src/index.ts:96-132`), so a container that answers once and then crashes passes.
*Fix:* after the loop wait about 20 seconds, check all three again, and require a `RestartCount` of 0.

**5. Low, older: the registry login stays when an earlier step fails.** `.github/workflows/deploy.yml:156-173`
The new failure branch logs out, which is better than before. A failed pull, migration or `up` still ends the script without it. The token ends with the workflow run.
*Fix:* `trap 'docker logout ghcr.io >/dev/null 2>&1 || true' EXIT` right after the login, in place of the two single logouts.

**6. Low: the guide contradicts itself.** `docs/ops/DEPLOY_PROD.md`
Step 6 of the list under "First deploy" still says that only `http://127.0.0.1:4000/health` is asked. "First deploy" and "Re-deploy" say that a push to `main` deploys, which D-001 switched off. `docs/plans/CAL-242-secret-strength.md:7` still calls the check open.
*Fix:* correct the four places.

### The five questions

1. **Health block.** Once reached, it fails for missing, starting, unhealthy, restarting and a container without a health check, and passes when all are healthy, also when one gets there late (*run*). The quoting is right: nothing is expanded on GitHub's side, and `{{...}}` without `$` isn't a GitHub expression. For a missing container `docker inspect` may print an empty line first; the message then breaks over two lines, but the result is right. Three minutes are enough: the longest start period is 45 seconds, and five failed checks after it take at most about 100 more. An old container isn't mistaken for the new one when `up` has run: `up` replaces a container whose image changed, a failed `up` ends the script, and a new container begins as "starting" (*read*). With finding 1, though, nothing is looked at.
2. **Public output.** The new output is safe. The filter matches the only `FATAL` message (`shared/src/signingSecrets.ts:48`), which holds a setting's name and a fixed reason; it stops at the full stop and dropped an invented address and value from the same log (*run*). `docker compose ps` shows names, images, commands, states and ports, none of them private here. The former `logs --tail=80` is gone, a clear gain. Older steps: findings 2 and 3.
3. **Anything weaker.** No. Migration, permissions, trigger and registry login are unchanged, and the logout now also runs when the health check fails.
4. **Deleted files.** Nothing uses them. `legacy_cli/src/index.ts:103` writes a file with the report's name into the folder it is started from; it doesn't read the deleted one. The other mentions are in the decision log and in reviews.
5. **Documents.** The new paragraph in the guide and D-023 describe the intended behaviour. They are true once finding 1 is fixed; for the rest of the guide see finding 6.

### Not checked

- No workflow, image, real container or server. So whether `docker compose run` swallows the script on the server's version is not proven, only shown with a stand-in and by its documented default.
- Whether earlier deploys got past the migration, and what the server's settings file holds.
- Git's history, the approval settings of the `production` environment, and the branches below this one.

### Summary

The new check does what was asked and no longer publishes the containers' logs. But the migration command just before it can take the rest of the script with it, so that a deploy stops halfway and still shows green. Add `</dev/null` to that command before merging. Before the first deploy, also stop `docker compose` from printing a broken settings line in public.

### After the review (main session)
- 1. Fixed: the migration gets no input, and the step fails unless the script printed its last line. Tried with a stand-in that reads its input.
- 4. Fixed: healthy twice, 20 seconds apart.
- 6. Fixed.
- 2, 3 and 5 are older and go beyond what D-023 allows in this file. Asked.

### Recheck

Commit 5c74fba, 2026-12-27. Reviewer: security-reviewer.

**Verdict:** PASS WITH NOTES. Findings 1 and 4 are fixed well enough to merge, and finding 6 but for one line. Findings 2, 3 and 5 are open. Settle 2 before the first deploy and 3 before go-live.

*Run* means the whole "Roll the stack" step, taken from the parsed workflow file and run with `bash -e` and stand-ins for `ssh`, `git`, `docker` and `sleep`. *Read* means by reading only.

- **Input.** With `</dev/null` the script runs to its end. Without it, the same stand-in stops after the migration, and the final `grep` now fails the step (*run*). Of the other commands only `docker login` reads input, and that comes from its own pipe. `up` can ask a question in some cases, see note 1.
- **`tee` and `grep`.** A dropped connection, a failed migration, a failed `up` and an unhealthy container all fail the step; a good deploy passes (*run*). `pipefail` is needed there, since GitHub's default shell doesn't set it, and it is set. No earlier command prints a line that starts with "Deploy complete" (*read*).
- **Healthy twice.** A container that stops after 10 seconds, or keeps switching, fails; one that is healthy only after 140 seconds passes (*run*).
- **Public output.** Nothing new. `tee` prints what was printed before, through GitHub's masking, and its file stays on the temporary runner: no step uploads it.

Notes, all low:

1. `.github/workflows/deploy.yml:175`: `docker compose up` has prompts (its help offers `--y` to answer them), and an answer would be read from the script. One line taken there does no harm today, because the next one is blank (*run*). *Fix:* `</dev/null` there too. Don't use `--y`: it would agree to everything.
2. `.github/workflows/deploy.yml:182-197`: a container that crashes and is healthy again within the 20 seconds passes (*read*). *Fix:* compare `RestartCount` between the two checks. My earlier advice, to require 0, was wrong: a container that `up` left alone may have restarted long ago.
3. `.github/workflows/deploy.yml:182-199`: if all three are healthy for the first time in the last round, about 174 seconds in, there is no second check, and a good deploy fails with "one of them kept stopping" (*run*). It fails on the safe side, and running it again helps. *Fix:* count only the waiting rounds, or say "not healthy twice in time".
4. `docs/ops/DEPLOY_PROD.md:7`: the drawing still starts with a push to `main`. I missed it the first time.

Not checked: the same as above. In particular, the real `docker compose run` and `up` were not tried.

**After the recheck (main session):** all four notes are fixed: `up` gets no input, a restart between the two checks starts the wait again, only waiting rounds count, and the drawing in the guide no longer starts with a push.
