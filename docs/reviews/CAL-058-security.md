# CAL-058 security review: no start in production with a weak signing secret

Commit cbc0624 only; the commits before it belong to PR #126. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. No check was lost, and the commit adds no weakness. Finding 1 should be settled before the first deploy with this check.

*Run* means the root tests, the built programs started from a temporary copy without database or Redis, or the new test with single lines broken. *Read* means by reading only. No `.env` file or template was opened.

## Findings

### 1. Medium: a deploy can be reported as successful while `io` or `core` refuses to start
`.github/workflows/deploy.yml` (health probe after `up -d`) asks only `edge` on port 4000, and `edge` waits only for the others to be started, not healthy (`docker-compose.compact.yml:96-100`). `COLD_EMAIL_TRACK_SECRET` is checked only in `io` (`bundles/io/src/index.ts:88`).
*Scenario:* that one setting is still a placeholder. `io` restarts forever, `edge` is healthy and the deploy says "complete", while calls, Stripe and Vapi webhooks, emails and the unsubscribe page are down. The weak probe is older; the new refusal makes this case likelier. *Read.*
*Fix:* probe all three containers in the workflow (off limits, so a human must approve it). Until then, add to `docs/ops/DEPLOY_PROD.md` that `docker compose ps` must show `edge`, `core` and `io` healthy after each deploy.

### 2. Low: the reminder about the template's placeholder is gone
The old backlog row asked a human to blank the tracking key in the production env template. The Done row in `docs/backlog.md` and the plan no longer mention it. A copied template would now probably stop `io`, as in finding 1. I did not open the template, so whether it was done is unknown.
*Fix:* do it, or keep it as an open item.

### 3. Low: sample values from this public repository are accepted
`shared/src/signingSecrets.ts:7`: the sample signing values used in the test files are long and varied enough, and match no placeholder word (*run* with two of them). Someone who copies one into production is not stopped.
*Fix:* also refuse any value that contains the word "secret". A random value practically never does.

### 4. Low: the test does not hold three of the rules
`tests/signing-secrets.test.ts:72-87` still passes (*run*) when:
- a bundle starts its workers before the check (`bootWorkers()` moved up, or the workers imported at the top);
- `services/platform-service/src/index.ts:11` checks the customers' secret instead of its own;
- `services/notification-service/src/index.ts:12` no longer checks the tracking key.

*Fix:* compare the exact arguments for every service, and in the bundles require that the check comes before `bootWorkers();` and that no worker is imported statically.

### 5. Low, older: other secrets are checked only for presence
- `VAPI_WEBHOOK_SECRET` (`services/calling-service/src/lib/env.ts:10`) is chosen by us and protects a public address, so it deserves the same check most.
- `DNC_HASH_PEPPER` (`services/calling-service/src/lib/phone.ts:12`) protects the hashed phone numbers. It can't be changed later, so a weak one must be caught **before the first go-live**.
- `INTERNAL_SERVICE_TOKEN` (`bundles/core/src/index.ts:60`) protects routes that only the containers can reach.

`SECRETS_ENCRYPTION_KEY` must already decode to 32 bytes, although only when first used. *Read.*
*Fix:* a follow-up that passes these three to the same function. Check the values on the server first.

### 6. Low: two ways to run it are not covered
- `docker-compose.yml` and the services' own Dockerfiles don't set `NODE_ENV`, so only a missing secret stops them. That is right for development, but `docs/deployment/RUNBOOK.md:28-43` still describes that file as the production deploy.
- With `docker-compose.tiny.yml` the frontend is hosted elsewhere with its own `NEXTAUTH_SECRET`, which signs its session cookie and which nothing checks. With compact it gets the same value as the bundles, so theirs is the check.

*Fix:* mark the runbook's section as retired, and mention the second in the docs before tiny is used.

## Answers
- **Missing secret.** All three bundles and all nine services with the check exit with code 1 and never listen; the bundles do so with and without `NODE_ENV=production` (*run*). The check stands where the old loop stood.
- **Workers.** The bundles start none before the check (*run*). `campaign-service` and `calling-service` create theirs a moment before it, as they did before this commit. The process ends in the same step, before any job can arrive (*read*).
- **Weak secret.** Short, equal and weak tracking values stop the built bundles. Good ones let `edge` listen, and weak ones still do outside production (*run*).
- **Logs.** Only the setting's name and a fixed reason. No value appeared in any output (*run*).
- **Refused by mistake.** None of 2.1 million random values in hex, base64 and base64url, 16 to 48 bytes (*run*).
- **Whitespace.** Trimming only makes the check stricter. Signing and verifying use the same raw value, so a stray space breaks nothing within the bundles. Two secrets that differ only by outer spaces count as equal, which is the safe side.
- **`NODE_ENV`.** Set in the three bundle Dockerfiles and for every bundle in both production compose files; compact also sets it for the frontend (*read*).
- **Scripts.** The migration step, the seeds, the top-up report and `platform-service/src/worker.ts` sign nothing and don't need the check. A migration does run before a bad secret shows (*read*).
- **`docs/ops/DEPLOY_PROD.md`.** The commands give accepted values, and the warning about unsubscribe links is right. It leaves out two things: a value of few different characters is refused too, and while the tracking key is empty, a new `NEXTAUTH_SECRET` also ends tracking links and reply tokens.
- **Do the tests fail without the fix?** Yes for each rule in `signingSecrets.ts` and for a bundle without the call (8 of 8, *run*). Not for the cases in finding 4.

## Checks
`signing-secrets`, `no-secret-fallbacks`, `production-settings` and `crash-guard` pass (304 tests, *run*). No off-limits file, migration, dependency or secret in the commit.

## Summary for the human
Production now refuses a signing secret that is missing, short, a placeholder or shared between customers and operators, and it says which setting is wrong without showing the value. Nothing that was checked before was lost. Before the first deploy, check the three settings on the server, and afterwards check that all three containers are healthy, because the deploy itself looks only at one. The strength of the phone number pepper should be checked before go-live too, because it can't be changed later.

## After the review (main session)
Not rechecked by the reviewer.
1. `DEPLOY_PROD.md` says to look at all containers after a deploy. Probing them in `deploy.yml` needs a human's approval: CAL-242.
2. The reminder to empty the tracking key is in `DEPLOY_PROD.md`.
3. A value that contains "secret" or "password" is refused.
4. The test now covers the three cases. It found that calling-service started its workers before the check; moved (development only).
5, 6. Filed in CAL-242.
