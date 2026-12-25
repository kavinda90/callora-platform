# CAL-062 — security review

Branch `cal-062-key-access-log` vs `origin/main` (f58c89a..13e8da2; code 0597a83, migration d70113c, CI 16b4513). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-062-key-access-log.md`. Origin: `docs/reviews/CAL-033-security.md` finding 1.

**Verdict:** PASS WITH NOTES

CAL-033 finding 1 is fixed: key fetches now leave correct rows, and I found no way for a key or exception text to reach a row, an audit log line or
the metric. Findings 1 to 3 are Low and belong to this branch. Findings 4 to 7 pre-date it and should be fixed before go-live. None blocks this merge.

## Verified independently
- **Real stack.** Clean build of 13e8da2 in a scratch copy. The real `core`, `io` and `edge` bundles ran on a scratch Postgres 17 and Redis with
  `SECRETS_BACKEND=db`, all migrations applied and only the pgvector parts stubbed. A preload blocked every outside connection. All of it was
  stopped and deleted afterwards.
- **Tests.** `npm run test:all`: 10/10 pass, including the 71 new tests. No `.skip`, `.only`, `.fails` or `.todo`.
- **Scope.** No existing migration, lockfile, `package.json` or CLAUDE.md §7 file changed. The generated client is not committed.

## Criterion 12
Confirmed on the bundles, not in Docker. Real requests left one row each for `lead-service`, `campaign-service` and `crm-service` (`core`), and
`billing-service` and `notification-service` (`io`). Three more rounds added no row. All three bundles expose
`callora_key_access_log_write_failures_total` on `/metrics`, which Caddy does not forward (it sends only `/api/*` to edge).
No `edge` route fetches a key today, because `signupRisk.ts` is not called from anywhere, so `edge` leaves no rows.

## What can reach a row, a log or the metric
- **By construction.** The recorder receives a service, a key name, the backend name and a code. It never sees a value or an exception.
- **By test.** I searched the table, `/metrics` and all bundle logs for every 8-character piece of nine stored keys, their ciphertexts and the encryption
  key: no hits. A database error holding a marker was logged as `PrismaClientUnknownRequestError` only.
- **`SecretDecryptError`** carries the same message as before: two texts about `SECRETS_ENCRYPTION_KEY` (one with its decoded length), "payload too short", or
  Node's fixed authentication error. None holds a key or ciphertext. It does get out: the public Stripe webhook answers `Webhook Error: Unsupported
  state or unable to authenticate data` (`billing.ts:330`), and `services/billing-service/src/services/stripe.ts:22` logs the whole error. The GHL OAuth
  callback also returns it (`ghlPublic.ts:67`, read). Not a leak and not new. Add these to CAL-022, because a Prisma error on the same paths
  names the database host.

## The fetch does not depend on the audit write
- Database unreachable, or insert refused: the value came back in 0 to 7 ms with the `env` backend, and the backend's own error with `db`. Every
  failure was counted, one line was logged, and there was no unhandled rejection. The exception is a hung write (finding 1).

## Attribution
- I called every allow-listed key (32) through each service's own built `config.ts`: every row had the right service. The crm and campaign calls pass a
  literal. Cached and shared reads are covered by the unit tests and the CI check.
- A missing name, a wrong name and swapped arguments each fail `tsc`. My search for `getSecret` and `getServiceSecret` found the 22 call sites in the plan and no others.
- Key names are constants at every call site. The only route that takes a key name is the admin secrets route. It checks a fixed catalogue and
  never calls `getSecret`. So the map stays bounded.

## The 10-minute window
It can't hide a service, a key or a new kind of failure. An attacker can't suppress a row by reading first, because that read leaves the row. It does
hide how often a key was used, and anything running inside the same service looks the same. That is the spec's stated limit. See also finding 2.

## Migration and deploy order
- Two nullable `ADD COLUMN`s. An existing row survived. New code on the old table returned keys and counted each failed write (`P2022`). Old code
  on the new table still has its writes rejected by the client, as today. `deploy.yml` migrates first, which is right. Roll back the code only.
- **Drift:** `KeyAccessLog` does not appear in the output. The eight tables listed are the older drift (CAL-017).

## The CI check
- **Really fails.** It exited 1 for: the old table, one service's rows lost, decryption failures lost, an unknown field, a wrong service name, and a
  key value written to `backend`. It passed unmodified and cleaned up its rows.
- **Local only.** Six kinds of unset, malformed or remote URL were refused, including a host list, a `?host=` override and
  `localhost` as the password. None was printed. The child process repeats the check. A tunnel on localhost would pass, which I accept.
- **Not skipped by its own configuration:** no `if`, no `continue-on-error`. But nothing makes it required (finding 4).

## Findings
**1. Low (this branch): a hung audit write can block key fetches.** `shared/src/secrets/audit.ts:54,70`. Hung writes have no limit or timeout, and each holds a
connection from the shared pool. With `KeyAccessLog` locked and a pool of 3, fetches of new keys on the `db` backend failed with `P2024` after 10
seconds, and so did an unrelated query. This breaks criterion 7. It needs a lock on this one table, for example a long manual maintenance job, so it is
unlikely. Fix: allow one audit write in flight at a time, or a short transaction timeout, and count what is dropped.

**2. Low (this branch): a clock moved back stops the audit.** `audit.ts:47` compares wall-clock times. After a 6-hour step back, a read 5 hours later
left no row. Anyone able to change the server clock already controls the host, so this is a robustness gap. Fix: use `performance.now()`, or
treat a negative difference as a new window. The failure-log limit has the same flaw.

**3. Low (this branch): no test protects the required service argument.** qa's gap is real but small. Making it plainly optional already fails `tsc` in
`shared`. A **default** value compiles, and later calls that forget the name would then be recorded under the wrong service. Fix, one line in
`tests/key-access-log.test.ts`: `expect(getSecret.length).toBe(2)`, and the same for `getSecretSync`. The length is 2 in the build and falls to 1 with a default.

**4. Medium (pre-existing): no CI check is required to merge.** GitHub reports `main` as not protected, with no rulesets. A failing or skipped run, or a
`[skip ci]` commit, does not stop a merge or a direct push. Fix (Kavinda): protect `main` and require the three CI jobs.

**5. High (pre-existing): any tenant admin can crash the core bundle.** `POST /api/coaching/generate` with `{}` passes a null `userId` to an upsert that rejects it
(`services/campaign-service/src/services/coachingAnalyzer.ts:210`), and `routes/coaching.ts:77` has no `try`. One request through edge killed `core`.
Anyone who registers is an admin. Same cause as CAL-061 finding 1, so the general fix there covers the crash. The org-wide digest itself
can't work either and needs `findFirst` plus create.

**6. High (pre-existing): the compact stack does not pass on the settings that keys depend on.** `docker-compose.compact.yml` sets no `SECRETS_BACKEND` or
`SECRETS_ENCRYPTION_KEY`, so production would use the `env` backend and the admin secrets page can't save: on an edge started that way, the save
returned 500. `core` gets no `VAPI_PRIVATE_KEY` or `VAPI_PHONE_NUMBER_ID`, so every campaign is marked `FAILED` (`campaignWorker.ts:64`, read), and no
`STRIPE_SECRET_KEY`, which GDPR export and deletion need. `io` gets no Resend keys. Fix: decide on one backend, pass its settings to all three
bundles, and test a rotation there.

**7. Medium (pre-existing): one failed read of the Stripe key breaks billing until a restart.** `services/billing-service/src/services/stripe.ts:14-26` keeps the
failed result. I broke the key, sent one webhook, repaired the key and waited 65 seconds: webhooks still failed. A short database outage at first
use does the same, and stops webhooks, checkout and the portal. Fix: clear `_initPromise` on failure.

## Bypass table, rated for the backlog

| Path | Rating | Before go-live? |
|---|---|---|
| `crm-service/src/lib/stripe.ts:16`, `STRIPE_SECRET_KEY` | Medium | Yes. Full Stripe access with no row, and it serves GDPR deletion |
| `emailCampaignWorker.ts:35`, `RESEND_API_KEY`; `lib/email.ts:22`, `SMTP_PASS` | Medium | Yes. Can send mail as Callora. After a rotation in the admin page the old value stays in use |
| `calling-service/src/routes/webhook.ts:21`, `VAPI_WEBHOOK_SECRET` | Medium | Yes. The admin page offers to change it, with no effect. A leaked one allows forged call events |
| `campaignWorker.ts:36`, `VAPI_PRIVATE_KEY` | Low as a secret, since it only checks that it is set | Yes, because of finding 6. Remove the check from this service |
| Admin list, `platform-service/src/routes/secrets.ts:26-57` | Medium | Yes. **Any** platform user, not only a super-admin, got the real first and last four characters of the Vapi, Gemini and Stripe keys. No `AuditLog` or `KeyAccessLog` row was written. Return only `isSet` and `updatedAt`. The `cleartext` entries are IDs and settings, not keys, and can stay visible to super-admins |
| Keys held for the life of the process | Medium | Yes for Stripe and Vapi. Otherwise, put "restart all bundles" in the rotation runbook |

**The last row is incomplete in the spec.** Eight more places keep a key or a client built from it: `lead-service` `places.ts:38`, `gemini.ts:38` and
`leadScorer.ts:19`; `campaign-service` `callScorecard.ts:20` and `coachingAnalyzer.ts:29`; `calling-service` `promptShadow.ts:20` and
`transcriptRag.ts:29`; `notification-service` `coldEmailAi.ts:27`. Together with Stripe and Vapi, most costly vendor use therefore leaves a row at first use after a restart
and none later. Operators must not read a missing recent row as "not used". Fix them together: call `getSecret` each time, since it already caches for 60 seconds.

## Not verified
- CI itself: the branch is not pushed, so no run exists. I ran the same check locally, on Node 22 instead of CI's 20.
- **A second, wider search for bypasses.** Auto mode blocked my repo-wide search for vendor key names, and I did not work around it. I relied on an earlier search of
  `process.env` reads in the services, bundles, `shared`, scripts and frontend, which confirmed the spec's table, and on reading the known callers. A key read through
  a helper other than `requireEnv` could be missed.
- Docker, Caddy and the real server's settings. Finding 6 comes from the compose files in the repo.
- Successful vendor calls. Outside connections were blocked, so fetches were real but the calls after them failed.

## Before go-live
Findings 4 to 7 and the rows marked "Yes". Findings 1 to 3 are small and can go in one follow-up.

## Summary for the human
CAL-062 is safe to merge. Each time a service obtains a vendor key, Callora now records which service it was, when, and whether it worked, and never the key
itself. I confirmed this on the real services with a real database, including outages. Two cautions. Most services fetch a key once and keep it, so
the log shows the first use after a restart, not every use. And the production configuration in the repo does not yet switch on the encrypted key
store, so changing a key in the admin page would fail. I also found that any customer admin can crash a large part of the backend with one
request. It is the same kind of problem as in the CAL-061 review and should be fixed before launch. Please also turn on branch protection
for `main`, because today a failing check does not stop a merge.
