# CAL-062 — Every vendor-key fetch leaves a KeyAccessLog row

needs-approval: yes (production database migration on a security audit trail; Kavinda asked for this item to be started 2026-12-25) · type: security · owner: architect, then db-migration, backend-dev, qa, devops · services: `shared/`, auth, billing, calling, campaign, crm, lead, notification, platform

## Spec

**Problem.** CLAUDE.md rule 2 says every key fetch is recorded. None is (CAL-033 review, finding 1).
- `shared/src/secrets/audit.ts:37-45` writes `backend` and `errorMessage`. `KeyAccessLog` (`shared/src/prisma/schema.prisma:1029-1037`) has
  neither, so Prisma rejects every write and only a `console.warn` appears (`audit.ts:20-24`). The cast at `audit.ts:28-32` hides it from the typecheck.
- The service name would be wrong anyway. It comes from the `SERVICE_NAME` environment variable (`shared/src/secrets/index.ts:57-59`), which no
  compose file or Dockerfile sets, so it is `unknown`. In the `core`, `io` and `edge` bundles one process runs several services, so one variable
  could not name them.
- Only real backend reads reach the logger. A cached value is returned without it (`index.ts:66-70`), and the cache is shared by the whole
  process, so in a bundle the second service to use a key would never appear.
- On failure the raw exception text is passed on as `errorMessage` (`index.ts:84-91`). It can come from Prisma or the decrypt step.

Nothing reads the table today: no metrics, anomaly scan, admin page or retention job. An operator queries it by hand.

**User story.** As the operator, when a vendor key may have leaked, I can see which services obtained it, when, from which backend, and which
attempts failed.

**Decisions**
- **Add two nullable columns** in a new, additive migration: `backend` (`env`, `aws` or `db`) and `errorCode`. Without them an operator cannot tell
  a vault read from an environment read, or a missing key from a decryption failure. No backfill: the table has no rows written by this code. No new index (see Schema).
- **No free text.** `errorCode` replaces `errorMessage` and holds one of `NOT_FOUND`, `DECRYPT_FAILED` or `BACKEND_ERROR`, and is null on
  success. No exception message, stack, connection string, ciphertext, key or part of a key is stored.
- **`backend` is the configured backend.** The `db` backend falls back to the environment when it has no row (`shared/src/secrets/db.ts:28-34`)
  and will still say `db`.
- **"Every access" means every time a service obtains a key from the secrets module, cached or not**, recorded at most once per service, key and
  outcome per process in each 10-minute window. The outcome is success or the error code. The first one is always recorded. Logging every call would let a public webhook or a scoring loop
  write a row per request. Logging only backend reads would hide services that share the cache. A missing key, which is never cached, is limited
  the same way.
- **Volume.** The code fetches 25 service and key pairs today (the allow-lists permit about 40), so the ceiling for one process of each service is
  about 3,600 rows a day, or 1.3 million a year, and only if every pair is used all day. Real use will be far lower. No rows are deleted by this item (see Open question).

**Acceptance criteria**

1. After migrating an empty database, a successful fetch leaves one row with `service`, `keyName`, `fetchedAt`, `success: true`, `backend` and a
   null `errorCode`. No column holds the key value or any part of it.
2. A failed fetch leaves a row with `success: false` and the right `errorCode`: unset key `NOT_FOUND`; undecryptable row or missing or wrong
   `SECRETS_ENCRYPTION_KEY` `DECRYPT_FAILED`; anything else `BACKEND_ERROR`. The caller gets an error with the same message as today. Only the class of a decryption error
   changes (see Error codes); no caller checks it.
3. When the backend throws an error whose message holds a marker string shaped like a connection string or a key, the marker appears in no
   `KeyAccessLog` column and in no log line written by the audit code.
4. `service` is the calling service's name, never `unknown`, for every production call site: each service's `getServiceSecret`, and the direct
   `getSecret` calls in campaign-service (`callScorecard.ts:21`, `coachingAnalyzer.ts:30`) and crm-service (`ghlClient.ts`, `ghlPublic.ts`). It does
   not depend on an environment variable, and a call that leaves the name out fails the typecheck.
5. In one process, service A fetches a key and service B then gets it from the cache: there is a row for each. The same holds for two concurrent
   first reads.
6. In one process, many reads of one key by one service within 10 minutes leave one success row, and many reads failing with the same
   code leave one failure row. A read after the window leaves another. The first success after a failure is recorded at once, unless a success is
   already on record in the current window; so is a failure with a different code. Tested with fake timers.
7. A fetch returns its value, or its own error, without waiting for the audit write, and is unaffected when the write rejects, hangs or throws
   synchronously. This covers `getSecretSync` too, although nothing
   calls it today.
8. A failed write does not count towards the window, so a later read tries again. It increments a failure counter exposed on `/metrics` of
   each production bundle (the services run alone have no such route) and logs
   at error level with the key name, service and error name or code only, at most once a minute per process with the number of failures.
9. The silent skip when the `keyAccessLog` delegate is missing (`audit.ts:33-36`) is gone: it counts and logs as in criterion 8. The writer is
   typed against the generated client, so a field the model lacks fails the typecheck.
10. **Real-schema check in CI.** A job applies the committed migrations to Postgres, calls the real writer through the real client, and reads back a
    success row and a failure row. It fails the build if the write is rejected, is not skipped in CI, and fails against today's code. Mocks do not
    satisfy this. The existing `migrations` job already has Postgres (`.github/workflows/ci.yml:49-80`).
11. The migration only adds the two columns (an index is the architect's call); no existing migration changes. Typecheck and `npm run test:all` pass.
12. Manual, on the compact stack: trigger a Gemini call from lead-service and one from campaign-service, then
    `SELECT service, "keyName", success, backend FROM "KeyAccessLog"` shows both service names.

**Behaviour changes to expect**
- `KeyAccessLog` starts to fill.
- Optional keys that are not set (for example the number-reputation keys) show as `success: false`, `NOT_FOUND`.
- Auth-service has an allow-list but never fetches through it, so it has no rows. Bootstrap secrets such as `NEXTAUTH_SECRET` are read from the
  environment and are not vendor keys.
- `fetchedAt` is when a window's first access happened, not every use.

**Out of scope**
- CAL-043 (typing Prisma calls generally). Only this writer must be checked.
- An admin page, alert rules or a retention job for the table.
- Moving the paths below onto `getSecret`, or changing how services hold keys.

**Findings: keys used without a row. File as follow-ups; this item does not fix them.**

| Where | What |
|---|---|
| `services/crm-service/src/lib/stripe.ts:16` | `STRIPE_SECRET_KEY` from `process.env` |
| `services/campaign-service/src/workers/campaignWorker.ts:36` | `VAPI_PRIVATE_KEY` from `process.env` |
| `services/notification-service/src/workers/emailCampaignWorker.ts:35` | `RESEND_API_KEY` from `process.env` |
| `services/notification-service/src/lib/email.ts:22` | `SMTP_PASS` from `process.env` |
| `services/calling-service/src/routes/webhook.ts:21` | `VAPI_WEBHOOK_SECRET` from the environment |
| `services/platform-service/src/routes/secrets.ts:27-57` | Admin list decrypts every stored secret and returns a preview (masked, or whole for `cleartext` entries). No row, no `AuditLog`. Rule 2 says not even masked |
| `services/calling-service/src/services/vapiClient.ts:24-29`, `services/billing-service/src/services/stripe.ts:12-20` | Fetch once, then keep the key for the life of the process. Later use is not logged, and a rotated key needs a restart |

The first five break rule 2 in their own right. A rotation made in the admin UI does not reach them, so after a leak the old key stays in use.

**Compliance / security notes**
- CLAUDE.md rule 2. Required before go-live.
- The row holds no tenant data and no secret. The audit trail shows which service obtained a key, not which user or request.
- Until the follow-ups are done, an empty result for a key does not prove that it was not used.
- The migration is additive and safe to apply before the new code. `shared/src` changes outside Prisma need the architect's sign-off.

**Open question for Kavinda**
- How long should rows be kept? Deleting audit data is your call. **Default in this spec: keep everything, add no deletion**, and revisit before the
  table has a year of data. A 12-month retention job would be a sensible follow-up.

## Technical plan

### Approach
Record in one place, around the read instead of inside it. `getSecret` and `getSecretSync` take the calling service as a required second argument,
get the value (cache, shared in-flight read or backend), then hand the outcome to a recorder in `shared/src/secrets/audit.ts`. Each caller
records for itself, so cached values and shared reads are covered. The recorder never throws, limits rows with one small map, and
writes through the typed client. Services change only by passing their name. A CI step then calls the real code against the migrated Postgres.

**`shared/src` sign-off (CLAUDE.md §6).** Approved for `shared/src/secrets/{index,audit,backend,db}.ts` and one counter in
`shared/src/observability/metrics.ts`. The new argument breaks the build of every service that calls these functions, so shared and all call
sites change in one commit. `shared/src/index.ts` does not change.

### Decisions
- **Service name: a required argument with a closed type.** `service: SecretConsumer`, a union of service names. A missing name, a typo and
  swapped arguments all fail the typecheck. This works in the services today: the declarations of the secrets module don't depend on the
  generated client, so CAL-043 does not blind them. Each `SERVICE_NAME` in `config.ts` is a `const`, so its literal type fits without an import.
  Rejected: `AsyncLocalStorage` or a "register your name" call (both can be forgotten), and a factory per service (more code, same result).
- **Call sites: all 22**

  | File | Lines | Argument |
  |---|---|---|
  | `services/{auth,billing,calling,lead,notification,platform}-service/src/config.ts` | `getServiceSecret` and `getServiceSecretSync` in each: 22, 27 / 29, 34 / 36, 41 / 26, 31 / 46, 51 / 30, 35 | `SERVICE_NAME` |
  | `services/campaign-service/src/services/callScorecard.ts`, `coachingAnalyzer.ts` | 21 / 30 | `"campaign-service"` |
  | `services/crm-service/src/services/ghlClient.ts` | 39, 63, 64, 106, 107 | `"crm-service"` |
  | `services/crm-service/src/routes/ghlPublic.ts` | 79, 205, 284 | `"crm-service"` |

  Callers of `getServiceSecret` don't change. Gateway, analytics and the bundles fetch nothing.
- **Keep the 10-minute window.** It is one `Map` and one comparison. The simpler rules fail the spec: a row per backend read hides services that
  share the cache, and a cache per service still gives an unset key a row per request, because misses are not cached and the webhook routes that
  read them are public. Simplified: no timers, no eviction, no queue, no retry.
- **State and bounds.** The map goes from service, key and outcome to the time of the last row. Service names and key names are constants in code
  and there are four outcomes, so it holds about 100 entries at most. Key names must never come from a request; say so in a comment.
  It lives per process, so a restart starts a new window. `clearSecretsCache()` does not reset it; `_resetBackendForTesting()` does.
- **Behaviour**

  | Case | Result |
  |---|---|
  | Two services, concurrent first read | One backend read, one row each |
  | One service, concurrent first reads | The entry is set synchronously before the write starts, so one row |
  | Write rejected | The entry is removed, if it is still the one this write set. The next read tries again, so at most one attempt per entry is in flight |
  | Write hangs | The entry stays, so the next attempt is after the window. Nobody waits, but it is not counted as a failure |
  | Delegate missing or synchronous throw | The write runs in an `async` function, so both become rejections and take the same path |
  | `getSecretSync` | Same recorder; the write is started and not awaited. On the `db` backend a non-bootstrap key throws as today: `BACKEND_ERROR` |
  | Process exits right after a read | The row can be lost. Accepted |

- **Error codes come from the error's class, never its text.** Today both missing-key paths throw `SecretNotFoundError` (`backend.ts:20`,
  used by `env` and `db`). Decryption throws plain `Error`s and Node crypto errors (`crypto.ts:14-47`), which look like any other failure. So
  `db.ts:35` wraps only `decryptSecret` and rethrows a new `SecretDecryptError` with the same message.

  | Error | Code |
  |---|---|
  | `SecretNotFoundError` | `NOT_FOUND` |
  | `SecretDecryptError` | `DECRYPT_FAILED` |
  | Anything else: Prisma, the `aws` stub, unsupported sync read, non-`Error` values | `BACKEND_ERROR` |

  The recorder receives only the code, so exception text can't reach the row or the log.
- **Typed writer.** Drop the cast. Declare `const data: Prisma.KeyAccessLogUncheckedCreateInput = { … }` and pass it to
  `prisma.keyAccessLog.create`. Inside `shared`, `prisma` has the real `PrismaClient` type (`prisma/index.ts:92`) and the import resolves in
  `src/prisma/generated`. An unknown field in that literal is a compile error. CI generates the client before the build (`ci.yml:38-44`), and so do the
  bundle Dockerfiles. The generated client in git is older than the schema, so **run `prisma:generate` before any local typecheck, and don't
  commit the result**.
- **Metric.** `callora_key_access_log_write_failures_total`, no labels, on the existing `registry` in `shared/src/observability/metrics.ts`. All
  three bundles serve that registry on `/metrics` (`bundles/{edge,core,io}/src/index.ts`).
- **Failure log.** `logger.error` with `keyName`, `callerService`, `failures` (since the last line) and the error's `name`, plus its `code` if it
  matches `/^P\d{4}$/`. Never the message or the error object. Use `callerService`, because the logger already sets `service`. At most one line a
  minute; failures in a quiet minute appear in the next line, and always in the counter.

**Contract** (qa can write tests against this while backend-dev builds):
```ts
// shared/src/secrets/audit.ts
export type SecretConsumer =
  | "auth-service" | "billing-service" | "calling-service" | "campaign-service"
  | "crm-service" | "lead-service" | "notification-service" | "platform-service";
export type KeyAccessErrorCode = "NOT_FOUND" | "DECRYPT_FAILED" | "BACKEND_ERROR";
/** Fire and forget. Never throws. errorCode null means success. */
export function recordKeyAccess(entry: {
  service: SecretConsumer; keyName: string; backend: string; errorCode: KeyAccessErrorCode | null;
}): void;

// shared/src/secrets/index.ts
export async function getSecret(name: string, service: SecretConsumer): Promise<string>;
export function getSecretSync(name: string, service: SecretConsumer): string;
```

### Changes by owner

**db-migration**
- [ ] `shared/src/prisma/schema.prisma`, `KeyAccessLog`: add `backend String?` and `errorCode String?`.
- [ ] New folder `shared/src/prisma/migrations/<timestamp>_key_access_log_backend_error_code/`, created with `prisma migrate dev`. Expected SQL:
  `ALTER TABLE "KeyAccessLog" ADD COLUMN "backend" TEXT, ADD COLUMN "errorCode" TEXT;` and nothing else. If the tool adds statements for older
  drift, stop and report them. `.claude/settings.json` denies `Edit` on this directory; if creating the folder is refused, stop and ask Kavinda.

**backend-dev** (one mechanical edit across services, so one person and one commit; this is the exception to "one service per task")
- [ ] `shared/src/secrets/backend.ts`: add `SecretDecryptError`. `db.ts`: throw it around `decryptSecret` only.
- [ ] `shared/src/secrets/audit.ts`: rewrite to the contract. Delete the delegate check, the cast and the header comment about "Agent 1A".
- [ ] `shared/src/secrets/index.ts`: record around the read as described, for success and failure, cached or not. Delete `callerService()`. Reset the
  recorder in `_resetBackendForTesting`. Correct the usage example, and the comment that says the cache lasts 10 minutes (it is 60 seconds).
- [ ] `shared/src/observability/metrics.ts`: the counter. Import it from there; the barrels don't change.
- [ ] The 22 call sites above, and nothing else in those files.
- [ ] Prove the typing: add a made-up field to `data`, see `tsc` fail in `shared`, remove it. The same for one call without a service name.
- [ ] `npm run build --workspaces --if-present`.

**devops**
- [ ] `.github/workflows/ci.yml`, job `migrations`, directly after `prisma migrate deploy` (no `continue-on-error`):
  ```yaml
  - name: Build shared with the generated client
    run: |
      npm run prisma:generate -w @callora/shared
      npm run build -w @callora/shared
      # tsc does not emit the generated client; the Dockerfiles copy it the same way (CAL-043).
      cp -r shared/src/prisma/generated shared/dist/prisma/generated
  - name: KeyAccessLog rows are written through the real client
    timeout-minutes: 2
    run: node tests/integration/key-access-log.check.mjs
  ```
  `deploy.yml` is not touched.

**qa** (only `tests/**` and `vitest.root.config.ts`)
- [ ] `tests/integration/key-access-log.check.mjs` (new): a plain Node script using `node:assert`. The name doesn't match `tests/**/*.test.ts`,
  so `npm run test:all` never picks it up. It loads `shared/dist/secrets/index.js` and `shared/dist/prisma/index.js`, sets `SECRETS_BACKEND=db` and a
  random `SECRETS_ENCRYPTION_KEY` before loading them, and exits 1 (never skips) when `DATABASE_URL` is missing or its host is not localhost.
- [ ] `tests/key-access-log.test.ts` (new): unit tests that import `shared/src/secrets` and mock `shared/src/prisma/index` and the logger. Add the
  `.js` to `.ts` alias from `services/lead-service/vitest.config.ts` to `vitest.root.config.ts` if the imports need it.

**security-reviewer**: `docs/reviews/CAL-062-security.md`. Focus on what can reach the row and the log. Read the output of the non-blocking drift step.

### Schema
Two nullable text columns, additive, no rewrite of the table. **No index.** The existing one is `(service, fetchedAt)`. "Who used key X" scans the
table, which is fine for a rare manual query at this size; add `(keyName, fetchedAt)` if a page or alert ever reads it.

**Drift check.** `ci.yml` compares the migrated database with `schema.prisma`, but with `continue-on-error`. A mismatch in this table would therefore not
fail that step, so read its output: `KeyAccessLog` must not appear. The new check reads both columns back, so a missing column does fail the build.

**Deploy order.** Migration first, then code; `deploy.yml` already does this. Old code on the new table behaves as today (writes rejected). New code
on the old table still returns keys, but every audit write fails and is counted.

### Cross-cutting checks
- **`getSecret()` (rule 2):** the point of the item. No value, part of a value or exception text is stored or logged.
- **Tenant scoping:** the table is platform-wide and holds no tenant data. No tenant query is added, so no cross-tenant test applies.
- **Audit log (rule 7):** no platform mutation. **Quota and spend cap, DNC and consent:** untouched.
- **Webhook signatures (rule 6):** Resend and GHL routes fetch their secret through this path. The value, the error message and the timing don't change.

### Tests required (qa)
Numbers in brackets are the acceptance criteria.
1. [2, 3] Each error class gives its code, on async and sync paths: unset key; bad ciphertext, wrong, missing and short encryption key; a Prisma
   error, a thrown string. The caller sees the same message. With a marker in the error message, the marker is in no `create` argument and no log argument.
2. [5] Cached value for a second service; two services at once (one backend read, two rows); one service at once (one row).
3. [6] Fake timers: 100 reads give one row; just under and at 10 minutes; failure then success; success, failure, success in one window
   (two rows); `NOT_FOUND` then `BACKEND_ERROR` (two rows).
4. [7, 8, 9] `create` rejects, throws, never settles, and `keyAccessLog` is undefined: value or original error returned, no unhandled rejection. After a
   rejection the next read writes again. Counter goes up by one each time. 50 failures in a minute give one log line; the next line has the number.
5. [4] A source scan: `process.env.SERVICE_NAME` does not appear in `shared/src/secrets`. The typecheck covers the call sites.
6. [1, 2, 10] The real check. Store an encrypted secret and fetch it as two services: two rows with the right service, `db`, `success: true` and a null
   code. Fetch an unset key and an undecryptable row: `NOT_FOUND` and `DECRYPT_FAILED`. Wait for rows by polling, up to 10 seconds. The table's
   columns are exactly the seven expected, and no column holds the secret. Use unique key names and delete the rows afterwards.
7. [10] Show that test 6 fails with the old `shared/src/secrets/`, both with and without the new columns. Record it in the log.
8. [11] Full build and `npm run test:all`. Existing mocks of `getSecret` need no change; they ignore the extra argument.

Criterion 12 is manual, on the compact stack.

### Conflicts with CAL-061
At the time of writing that branch holds only its spec. It is expected to touch `shared/src/auth/**`, each `middleware/requireAuth.ts` and
possibly `shared/src/index.ts`. This item touches none of them; its service edits are in `config.ts` and four other files.
- `vitest.root.config.ts`: both may edit it for root tests. Keep our edit to the one alias line.
- `docs/backlog.md`: the main session edits it, after each merge.
- Whichever merges second rebases and runs the full build. A new `getSecret` call without a service name then fails the typecheck.

### Risks & rollback
- **An audit gap is still possible** if the database is down or the process dies. By design a key fetch never waits for its row. The counter shows
  rejected writes, but nothing alerts on it yet.
- **More writes to Postgres**, bounded by the window. While writes are rejected, each read may try once more, one at a time per entry.
- **CI check too slow or flaky:** it polls, so a slow write is not a failure.
- **Rollback:** revert the code and leave the columns. They are nullable and nothing else reads them. Don't write a down migration.

### Order
1. db-migration. In parallel: qa on the unit tests, against the contract.
2. backend-dev, after `prisma:generate` with the new schema.
3. qa on the real check, and devops on `ci.yml`, in parallel. They must land together, or CI calls a missing file.
4. security-reviewer, then one PR (human merges). The manual check (criterion 12) before go-live.

### Proposed follow-ups (for the product-owner; not in this item)
- **F-1 (backend-dev, Low):** in the bundles, HTTP metrics and log lines are labelled `callora`, not the service, because they also rely on the
  unset `SERVICE_NAME` (`shared/src/observability/httpMetrics.ts:27`, `logger.ts:19`).
- **F-2 (devops, Low):** alert on `callora_key_access_log_write_failures_total`.
- When CAL-043 makes the shared build emit the generated client, remove the `cp` step from `ci.yml`.

## Log
- 2026-12-25 product-owner: spec
- 2026-12-25 architect: technical plan
- 2026-12-25 Kavinda: approved creating one new migration folder with `prisma migrate dev` (adds `backend` and `errorCode` to `KeyAccessLog`)
- 2026-12-25 db-migration: stopped, nothing created. `prisma migrate dev` refuses a non-interactive shell, and older drift (CAL-017) would be included, among it dropping `CallEmbedding.embedding`
- 2026-12-25 Kavinda: approved writing the one new folder from `prisma migrate diff` (old schema to new schema) instead, containing only the `KeyAccessLog` statement
- 2026-12-25 db-migration: added `backend` and `errorCode` to `KeyAccessLog`; Kavinda created the migration folder `20261225094924_key_access_log_backend_error_code`. Verified on a scratch Postgres: full history deploys, an existing row survives, only the two nullable columns are added (d70113c)
- 2026-12-25 backend-dev: required service argument at all 22 call sites, typed fire-and-forget writer with error codes, window and failure counter; build and test:all pass, rows checked on a scratch Postgres (0597a83)
- 2026-12-25 devops (main session): CI steps in the `migrations` job, as planned (16b4513); the check script itself is qa's
- 2026-12-25 qa: 71 unit tests in `tests/key-access-log.test.ts` and the real-schema check. Check passes on the new code (6 rows) and fails on the `ac217c8` `shared/` both with the new columns and on a database without them (exit 1, "expected 6 KeyAccessLog rows, found 0"); full build and `test:all` pass (916 tests). Only surviving mutation: a default for the service argument, which is the typecheck's job (13fb39f)
- 2026-12-25 security-reviewer: PASS WITH NOTES (docs/reviews/CAL-062-security.md); criterion 12 confirmed on the built bundles, not in Docker; follow-ups to be filed
