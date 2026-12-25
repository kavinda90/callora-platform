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
  a vault read from an environment read, or a missing key from a decryption failure. No backfill: the table has no rows written by this code.
- **No free text.** `errorCode` replaces `errorMessage` and holds one of `NOT_FOUND`, `DECRYPT_FAILED` or `BACKEND_ERROR`, and is null on
  success. No exception message, stack, connection string, ciphertext, key or part of a key is stored.
- **`backend` is the configured backend.** The `db` backend falls back to the environment when it has no row (`shared/src/secrets/db.ts:28-34`)
  and will still say `db`.
- **"Every access" means every time a service obtains a key from the secrets module, cached or not**, recorded at most once per service, key and
  outcome per process in each 10-minute window. The first one is always recorded. Logging every call would let a public webhook or a scoring loop
  write a row per request. Logging only backend reads would hide services that share the cache. A missing key, which is never cached, is limited
  the same way.
- **Volume.** There are about 40 service and key pairs, so the ceiling for one process of each service is about 6,000 rows a day, or 2 million a
  year, and only if every pair is used all day. Real use will be far lower. No rows are deleted by this item (see Open question).

**Acceptance criteria**

1. After migrating an empty database, a successful fetch leaves one row with `service`, `keyName`, `fetchedAt`, `success: true`, `backend` and a
   null `errorCode`. No column holds the key value or any part of it.
2. A failed fetch leaves a row with `success: false` and the right `errorCode`: unset key `NOT_FOUND`; undecryptable row or missing or wrong
   `SECRETS_ENCRYPTION_KEY` `DECRYPT_FAILED`; anything else `BACKEND_ERROR`. The caller gets the same error as today.
3. When the backend throws an error whose message holds a marker string shaped like a connection string or a key, the marker appears in no
   `KeyAccessLog` column and in no log line written by the audit code.
4. `service` is the calling service's name, never `unknown`, for every production call site: each service's `getServiceSecret`, and the direct
   `getSecret` calls in campaign-service (`callScorecard.ts:21`, `coachingAnalyzer.ts:30`) and crm-service (`ghlClient.ts`, `ghlPublic.ts`). It does
   not depend on an environment variable.
5. In one process, service A fetches a key and service B then gets it from the cache: there is a row for each. The same holds for two concurrent
   first reads.
6. In one process, many reads of one key by one service within 10 minutes leave one success row, and many failed reads leave one failure row. A
   read after the window leaves another. A success after a failure is recorded at once. Tested with fake timers.
7. A fetch returns its value, or its own error, without waiting for the audit write, and is unaffected when the write rejects, hangs or throws
   synchronously. This covers `getSecretSync` too.
8. A failed write does not count towards the window, so a later read tries again. It increments a failure counter exposed on `/metrics` and logs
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

## Log
- 2026-12-25 product-owner: spec
