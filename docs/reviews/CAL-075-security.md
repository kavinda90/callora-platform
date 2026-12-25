# CAL-075 — security review

Branch `cal-075-secrets-list` vs `origin/main` (712e2fe..fea3faa; code 3fcd5e9). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-075-secrets-list.md`. Origin: `docs/reviews/CAL-062-security.md` bypass table.

**Verdict:** PASS WITH NOTES

The secrets list no longer returns any part of a stored key, for any role. Notes 1 to 3 are Low and don't block the merge. Looking for other leaks turned up two older problems, 4 (High) and 5 (Medium), that need
their own backlog items before go-live.

## Verified independently
- **Real app.** I ran the built platform app with the real encryption code, an in-memory stand-in for the database and made-up keys, and searched every response, audit row and log line for any four characters of the key.

| Request | Result |
|---|---|
| GET, PUT without a token; GET with a tenant-signed token | 401 |
| PUT, DELETE as an ordinary platform user | 403, nothing saved, no audit row |
| PUT, DELETE as super-admin | 200, only `ok` (and the key's name on PUT); audit row has the name, not the value |
| PUT with an unknown name, wrong field, object value, over 8,192 characters, broken JSON | 400, value not repeated |
| PUT when the database error text contains the key | 500 `Internal server error`; the log has only the error type and code locations |
| GET as super-admin and as an ordinary user | Keys always `preview: null`; IDs and settings for super-admins only |
| Value that can't be decrypted (damaged, or null) | `DECRYPT_ERROR`, no stored text; the rest of the list still loads |
| Row whose name is no longer in the catalog | Not listed. DELETE answers 400, so it can't be removed from the admin page (older behaviour) |

- **Tests really fail without the fix.** In a scratch copy, the old masking code fails 3 of the 5 tests, as the plan says. Showing the full key to super-admins, IDs to everyone, stored text on a decrypt error,
  or the last three characters each fails at least one test. Gaps are in finding 1.
- **`cleartext` entries.** All 16 are price, meter or number IDs, mail settings, or limits. None is a credential with the providers the catalog names. One caution, finding 2.
- **Admin page (read).** `preview` is already typed `string | null` and renders blank. "Set", "empty", the missing-key banner and Replace don't use it. Ordinary users still see Replace and Unset, and get the 403 message.
- **`maskSecret`.** No reference is left in source or in the built packages.
- **Scope.** Seven files: the route, its test, three `shared/` files, the plan and the backlog. No migration, dependency, frontend, CLAUDE.md §7 file or anything under `shared/src/prisma/`. The generated Prisma files
  are modified in the worktree but not committed; keep them out of the commit.
- **Suite.** platform-service: 12 of 12 pass.

## Findings from this change
**1. Low: saving and removing keys has no test.** `services/platform-service/src/__tests__/secretsList.test.ts` covers GET only. With `requireSuperAdmin` removed from `routes/secrets.ts:65` and `:110`, or with PUT
returning the value, all 5 tests still pass. The same happens if `SMTP_PASS` or `VAPI_PRIVATE_KEY` is marked `cleartext`. The code is right today, but a later edit could let any platform user replace the Stripe key unnoticed.
Fix, preferably in this branch: test 403 for PUT and DELETE, the super-admin response and audit row, and that the seven keys in the catalog are not `cleartext`.

**2. Low (older marking, narrowed here): `SMTP_USER` is a credential with some mail providers.** `services/platform-service/src/lib/secretCatalog.ts:43`. With Resend it is the word "resend", but Postmark, for example,
uses the same server token as user name and password. After a switch, super-admins would see that token in full. Fix: remove `cleartext` from this entry.

**3. Low: outdated text.** `frontend/src/app/admin/secrets/page.tsx:42` says "Existing values are masked". Say that saved keys are never shown.

## Older problems, not from this change
**4. High: a failed outreach call writes the full Vapi key to the log.** `services/calling-service/src/routes/internal.ts:465` logs the whole error. `services/calling-service/src/services/vapiClient.ts:152` rethrows the axios
error, which carries the request headers, including `Authorization: Bearer <key>`. I ran the built `createCall` with a fake key and a faked 500 answer, and logged the error as line 465 does: the full key was in the output.
Any Vapi error or timeout on an outreach call would do it, so anyone who can read the logs could place calls at Callora's cost. Fix: log only the name, code and status there, and have `vapiClient.ts` throw a clean error
from all four functions. If outreach calls ever failed in a deployed environment, replace the Vapi key.

**5. Medium: Stripe's error text reaches customers.** `services/billing-service/src/routes/billing.ts:203`, `:246` and `:317` return `err.message`, and `services/crm-service/src/routes/privacy.ts:170` puts it in the data
export. For a wrong or expired key, Stripe's message contains the start and last four characters of that key. The Stripe library passes the message on unchanged (run against a fake server that sent such a message).
So after a bad key change, a tenant admin adding a card would see part of it. Fix: return a fixed message and log the error's type and code.

## Not verified
- The admin page in a browser, a real database, Docker, the live server, and the real Stripe and Vapi services.
- Every log line in every service. I searched for keys in responses, logs, error messages and masking code, and followed the Vapi, Stripe and Google paths.
- The full test suite, which the main session ran.

## Summary for the human
CAL-075 is safe to merge. The admin secrets page now shows only whether each key is set, when and by whom, and only super-admins see IDs and settings or can change anything. I suggest adding the missing tests for saving
and removing keys first. While checking for other leaks I found an older and more serious one: when an outreach call fails, the full Vapi key is written to the log. That, and Stripe error text shown to customers, should be fixed before go-live.
