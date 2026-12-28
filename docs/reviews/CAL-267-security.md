# CAL-267 security review: the API keys page works

**Verdict: PASS WITH NOTES**

Branch `cal-267-api-keys-page`, commit 7847cfc, reviewed 2026-12-28 against `origin/main` (9c99289).
*Run* = a test was run here. *Read* = by reading only. No server, browser or database was used.

The change itself is sound. The notes are about older code that customers can now reach. Finding 1 is best fixed in this branch, because it is small and the
first keys will be made with these choices. Findings 2 and 3 should be settled before go-live.

## Findings

### 1. Medium: the scopes do nothing, so a key can read more than the customer chose
`frontend/src/app/(dashboard)/settings/developers/api-keys/api-keys-client.tsx:12`, `services/auth-service/src/routes/developerKeys.ts:113`, `services/lead-service/src/middleware/apiKeyAuth.ts:118` (*Run* and *Read*)

lead-service copies a key's scopes onto the request, and nothing ever checks them. `/api/v1` has three routes, all read-only: contacts, leads and deals. So:
- "read" is what every key can do.
- "write" gives nothing. There is no route that writes.
- "webhook" gives nothing of its own, but a key with only "webhook" still reads all contacts, leads and deals, with phone numbers and email addresses. The existing test in `publicV1Auth.test.ts` gets its contacts with a key that has no scopes at all.

A customer who gives a tool a "webhook" key to limit it has given it their whole contact list. And if writing is added later, keys marked "write" today would gain that power unnoticed.
*Fix:* offer no choice: remove the checkboxes and say "This key can read your contacts, leads and deals." Create keys with `read` only, and let auth-service accept only `read`. Then let `/api/v1` refuse a key without `read`, with a test.

### 2. Medium: an operator signed in as a customer can make a key that outlasts the session
`services/auth-service/src/routes/developerKeys.ts:120` and `:182`, `services/platform-service/src/routes/impersonate.ts` (*Read*)

Such a session ends after 15 minutes and is only for super admins. A key made in it has no end date, and both the key and its audit row name the customer's admin, not the operator. The start of the session is recorded, the key isn't tied to it.
Changing the plan and deleting the account already refuse these sessions. The route is older than this branch and could be called directly before.
*Fix:* refuse create and revoke when the session has `impersonatedBy`, as `services/crm-service/src/routes/privacy.ts:190` does, with a test.

### 3. Medium: our public documentation calls the key "publishable"
`docs/public/api/overview.mdx:16` (*Read*)

"Publishable" usually means that a key may be placed in a web page. This one reads all of the customer's contacts, so it must stay secret. The page also gives a wrong format (`cal_live_...`; real keys start with `cal_`).
The API keys page doesn't say what a key can read or that it must be kept secret, only that it is shown once. The gateway's comments use the same word.
*Fix:* write "secret API key", correct the format, and add a sentence on the page: "Anyone with this key can read your contacts, leads and deals. Keep it on your server."

### 4. Low: requests with a key are limited per address, not per key
`bundles/edge/src/index.ts:141` and `:420`, `services/api-gateway/src/index.ts:53` and `:315` (*Read*)

The limit of 120 a minute counts signed-in users one by one, and everyone else by address. API keys fall under "everyone else". Customers whose tools run at the same provider can share an address, and then one can use up the others' allowance.
The other way round, one key used from several addresses gets several allowances. Each call is counted, but the plans have no monthly limit yet (CAL-261).
*Fix:* add a limit per key in lead-service, after the key is checked, and set the monthly limit with CAL-261.

### 5. Low: two error texts can be wrong
`frontend/src/app/actions/api-keys.ts:25` and `:48` (*Read*)

- Every 403 becomes "Only an admin of your organisation can do this." auth-service also answers 403 when the email address isn't confirmed, and its own helpful text is then lost.
- Revoking a key that is already revoked, for example in another tab, answers 404. The page then says the key "may still work", which is untrue, and still shows it as active until a reload.

Both err on the safe side.
*Fix:* use the admin text only if the API gave no explanation. Treat 404 as "This key is already revoked or no longer exists", and reload the list.

### 6. Info
- **No link leads to the page.** Nothing in `frontend/src` links to `/settings/developers/api-keys`, so customers must know the address (*Read*). Add the link once finding 1 is fixed.
- **Everyone in the organisation sees the list**, with names, first characters and last use, and also the buttons, which are refused for non-admins. The full key is never in the list. Harmless while each customer has one user; hide the buttons with CAL-259.
- **A key whose creator no longer exists keeps working** (`services/lead-service/src/middleware/apiKeyAuth.ts:95`). Nothing removes a single user today, and the CAL-259 plan marks people as removed and revokes their keys. Keep that part of the plan.
- **No limit on the number of keys**, and keys never expire. Only an admin can make them.
- **No test sends a revoked key** to `/api/v1`. Add one next to those in `publicV1Auth.test.ts`.

## What was checked and is in order

| Question | Result |
|---|---|
| Roles | Create and revoke need an admin (*Run* for Member on both and Viewer on create). The role in the login is compared with the database on each request (*Read*) |
| Tenant isolation | Organisation comes from the verified login or from the key's own row, never from input. List, revoke and all three `/api/v1` routes are limited to it. Another customer's list and revoke were tried (*Run*); `/api/v1` *Read* |
| Key shown once | 32 random bytes; only a hash is stored (*Run*). The full key is in the answer to "create" and in the open page until it is dismissed or left. It isn't put in the address, browser storage, the audit row or `revalidatePath` (*Read*) |
| Logs | No log line on this path writes the request's or answer's body, or the header with the key (*Read*) |
| Revoked key | The key is looked up on each request, without a cache, so it stops with the next one. A request already running finishes (*Read*) |
| D-026 | A key whose creator is now a Member or Viewer is refused and not counted (*Run*). A role change revokes the person's keys in the same transaction (*Run*, with a stand-in for the database) |
| Blocked accounts | Suspended, cancelled and closed customers are refused. Overdue ones can still read with a key, as decided in CAL-124 (*Read*) |
| Deleted data | `/api/v1` leaves out deleted contacts, leads and deals. Deleting an organisation deletes its keys (*Read*) |
| Same key setting on both sides | `edge` and `core` both require `DNC_HASH_PEPPER` in `docker-compose.compact.yml`, so keys made in one are recognised in the other if both get the same value (*Read*) |
| Error texts | No internal text reaches the browser: unknown errors get a fixed sentence (*Run* for revoke), and the load error is now fixed text too (*Read*) |
| Off-limits files, secrets, compliance checks | Not touched by the diff |

## What was run
- `tests/api-keys-action.test.ts` (3) and `tests/no-tenant-key-leak.test.ts` (1): passed.
- auth-service `roles` and `orgClosed` (13), lead-service `publicV1Auth` (16), campaign-service `settings-role-change` (15): passed. They use stand-ins for the database.
- **Couldn't run here:** `tests/rate-limits.test.ts` (the generated database client is missing from `shared/dist`) and the frontend typecheck (its packages aren't installed in this worktree). Both need a green CI run before the merge.

## Summary
The page now uses the right addresses, and creating, listing and revoking keys is properly limited to the customer's own organisation, with admins only for changes. Keys are stored as hashes, shown once, and stop
with the next request after they are revoked or their creator loses the admin role. Nothing found lets one customer reach another's data. The main problem is a promise the product doesn't keep: the three scopes look like
limits, but every key can read all contacts, leads and deals. Remove that choice, ideally in this branch. Before go-live, also stop operators from making keys in a customer's name, and stop calling the key "publishable".

## After the review (main session)

Not rechecked by the reviewer.

- **1, scopes:** fixed. The choice is gone, auth-service accepts only `read`, and `/api/v1` refuses a key without it.
- **2, operators:** fixed. Someone signed in as a customer can neither create nor revoke a key.
- **3, public docs:** fixed. The key is called secret, with its real format.
- **4, limit per key:** open, noted at CAL-261.
- **5, error texts:** fixed.
- **6:** the settings page now links to the keys, for admins. A test sends a revoked key. The number and age of keys stay unlimited.

Also in this PR, found by its database checks: two searches of one trial at the same moment could block each other, and one ended early with fewer leads (CAL-076, merged in #171). The rows are now locked in a fixed order. The limit of 50 leads was never passed. Not reviewed.
