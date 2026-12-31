# CAL-168 / CAL-280 / CAL-290 security review: six database indexes

**Verdict: FAIL.** One of the six, `Lead(organizationId, phone)`, makes the database refuse a lead with a very long phone text. It turns the existing opt-out check red in CI, and one such row in the live database would stop the deploy. Without that index, the other five can be merged.

Branch `cal-168-indexes`, commit `a0b921c` (PR 229), reviewed 2026-12-30 against `origin/main` (`96841ad`).

Run, on throwaway Postgres databases: all migrations; `prisma migrate diff`; the queries below with 4,000 campaigns and 1,000,000 leads, with and without the new lead indexes; the migration failing halfway and being repeated; the locks while it runs; `tests/integration/opt-outs.check.mjs` with and without the phone index.

Not run: the unit tests (no code changed), and a deploy.

## Findings

### 1. High (blocks the merge): the phone index refuses long phone texts, and the opt-out check fails

`shared/src/prisma/migrations/20261231000000_lookup_indexes/migration.sql:4`, `shared/src/prisma/schema.prisma:426`

A Postgres index entry can hold about 2,700 bytes. `Lead.phone` is text without a limit. With this index, a longer value can't be stored any more, and the index can't be made if one is already there: "index row size ... exceeds btree version 4 maximum 2704" (run, both ways).

*Scenario:*
- CI is red. "Migrations apply to a fresh database" fails in the step "An opt-out holds however the number is written", in both runs. The checks after it, for tenant isolation and deletion, are skipped. `tests/integration/opt-outs.check.mjs:335` stores a very long phone text on purpose, to show that it doesn't slow the opt-out check down. Run here: 1 of 27 cases fails with the index, and all 27 pass once only this index is dropped.
- If the live database holds one such row, the migration fails and the deploy stops. Nothing is lost: all six indexes are rolled back and the old app keeps running (run). But every later deploy stops too, until someone runs `prisma migrate resolve` on the server.

Today's import and lead search only take readable numbers, so new rows like this are unlikely. Older rows can hold anything; the opt-out query cuts the text at 256 characters for that reason (`services/calling-service/src/compliance/optOut.ts:33`).

*Fix:* leave this index out of the migration and the schema. It is the least useful one: the only search for an exact number is in outreach calls (`services/calling-service/src/routes/internal.ts:421`), and it took 2.7 ms without the index for a customer with 5,000 leads. If it is wanted later, limit the length of the column first. Don't change the check: it guards opt-outs.

The migration hasn't been deployed, so its file can still be corrected. It is a migration file, so the owner has to agree to that or do it.

### 2. Low: writes wait while the indexes are made

All six are made in one transaction. The table `Lead` was locked against writes for about 2 seconds with a million leads (run); reading goes on. The old app is still running at that moment, so calls, imports and call results that write a lead wait. Before go-live this doesn't matter. The pull request says to deploy at a quiet time, which is right.

*Fix:* none now. With many millions of rows, make indexes with `CONCURRENTLY`, each in a migration of its own.

## What was checked

| Question | Result |
|---|---|
| Names and columns match the schema | Yes, for all six. `migrate diff` shows only the older differences of CAL-017 |
| Only indexes, no data changes, no old migration touched | Yes |
| `Lead(campaignId, status, nextCallAt)` | Useful. The leads of one campaign: 0.01 ms instead of 4 ms. The sweep over all campaigns: 22 ms instead of 34 ms, because `status` isn't the first column. An index on `(status, nextCallAt)` would need 1 ms for the sweep. Fine as it is |
| `Task(leadId)`, `Task(contactId)`, `Note(organizationId)`, `ColdSend(stepId)` | No other index starts with these columns, so none is redundant. The last one solves finding 3 of `docs/reviews/CAL-121-erase-security.md` |
| Existing indexes | `ColdSend(providerMessageId)` has a unique index and a second, plain one. The plain one is redundant. Older, harmless |
| Tenant isolation | Not affected: an index doesn't change what a query returns |

## Does the backlog still say everything?

- **CAL-168:** the index is rightly gone. The row still says that OpenTelemetry never starts, and then that this is done: remove both. The double click on a demo call looks handled now (`services/calling-service/src/routes/demo.ts:296-298`, read, not run); check it and drop it if so.
- **CAL-280:** complete.
- **CAL-290:** the two points left are right. "Migration" in the text and db-migration as the owner no longer fit: neither point needs one.
- **CAL-029:** the credential is described in `docs/ops/DEPLOY_PROD.md`. "A signed timestamp isn't planned" is a decision that I found nowhere in `docs/decisions.md`. The risk is low (`docs/reviews/CAL-088-security.md`, "Replays"), but the owner should confirm it.
- **Missing:** `EmailCampaignList.listId` has no index either (same finding 3 of CAL-121). It is a small table; add it to CAL-290 or say that it isn't needed.
- The row in "Done" names leads by phone number. Remove that together with the index.

## Summary for the human

Five of the six indexes are fine and make lookups and deletions faster. The sixth, on leads' phone numbers, must come out: it makes the database refuse unusually long phone entries, an automatic check that protects opt-outs fails because of it, and one odd old entry could block a deploy. It brings little, so leaving it out costs nothing noticeable. After that, the checks in CI must be green before merging.

## After the review (main session)

1. Fixed: the index on `Lead(organizationId, phone)` is out of the migration and the schema. The owner replaced the migration file, which was not merged or deployed.
2. The deploy note in the pull request stays: deploy at a quiet time.
3. Backlog corrected: the rest of CAL-029 is open again, and CAL-168 names the other two index points.

## Recheck

**New verdict: PASS WITH NOTES.** Commit `a08a1b3`, 2026-12-30. The blocking finding is fixed, and nothing in the changes blocks the merge. CI must be green first: its database checks were still running at the time of this recheck.

Run on a new throwaway Postgres: all migrations; `prisma migrate diff`; `opt-outs.check.mjs` (27 of 27 cases), `tenant-isolation.check.mjs` and `calling-isolation.check.mjs`, all passed. The main session reports that the other database checks passed too; I didn't repeat those.

- **Finding 1: fixed.** The index on leads' phone numbers is in neither the migration nor the schema. The opt-out check is unchanged. The five indexes that are left hold only ids, a status and a date, so an unusually long text can't break them.
- **Finding 2: stays as a note.** Writes to a table wait while its index is made. The pull request says to deploy at a quiet time.
- **Schema and migration match.** The only differences are the older ones of CAL-017. No older migration was touched.
- **Backlog: corrected.** Two small leftovers: CAL-290 still says "migration" and names db-migration, although its two open points need none. The pull request's text still calls CAL-029 done, while its rest is open again.

If the first version of this migration was applied to a development database, Prisma will report there that the file has changed, and the phone index is still in it. Make such a database anew.
