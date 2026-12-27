# CAL-004 security review: raw SQL takes values only as parameters

Branch `cal-004-raw-sql`, commit 12a8393 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged. Nothing here has to be fixed first.

*Run* means the tests, or small checks in a temporary directory. *Read* means by reading only. No vendor and no database was used here; the author reports that every changed query was run on a private PostgreSQL.

## Findings in this branch

### 1. Low: two odd inputs to the transcript search behave differently
`services/calling-service/src/services/transcriptRag.ts:189` and `:192`. The live-call tool passes its arguments on unchecked (`routes/webhook.ts:152`).
- An empty `outcome` used to mean "no filter". `??` keeps the empty text (*run*), and the cast to the enum then refuses it (*read*).
- A `topK` that isn't whole stays so (*run*). It used to be written into the SQL, where PostgreSQL rounds it. As a parameter it may be refused (*read*, not tried on a database).

The live search catches the error and returns nothing, so no data is exposed. The search page checks both values itself. The whole feature is switched off (`lib/transcriptSearch.ts:8`).
*Fix:* `args.outcome || null`, and `Math.trunc(args.topK ?? TOP_K) || TOP_K` inside the limits.

### 2. Low: ordinary code can get past the guard
`tests/raw-sql.test.ts:10`. *Run:* the pattern misses `raw` when it is taken from `Prisma` together with another name or under a new name, when `Prisma` itself is renamed on import, and when `.raw` is on the next line. It finds both unsafe client methods however they are called by name, and all eight old files.
`tests/raw-sql.test.ts:13-15` reads only `.ts` files in the `src` directories of services, bundles and `shared`. No other shipped code queries the database today (*run*, search).
*Fix:* refuse any `raw` taken from `Prisma`: `/\bPrisma\s*\??\.\s*raw\b|\braw\b[^{}]*\}\s*=\s*Prisma\b|\bPrisma\s+as\b/` next to the present first part.

### 3. Low: comments still name the unsafe method
`shared/src/prisma/schema.prisma:1784` and `:1803` say that the embeddings are queried with it, and `CLAUDE.md:173` lists the audit as open. *Read.*
*Fix:* say `$queryRaw` in the schema comments with the next schema change, and let the human remove the line in `CLAUDE.md`.

## Older than this branch, unchanged by it

### 4. Low: two joins rely on the stored link
`services/campaign-service/src/workers/cohortFunnelWorker.ts:63-66` and `costRollupWorker.ts:58-61`. *Read:* the lead is limited to the job's organisation, but its contact and that contact's deals aren't. A wrong link would count another organisation's deal stage in the totals; no names or texts are selected. No code that creates or changes a lead sets its contact today, and the deal routes check who owns the contact, so I found no way to make such a link.
*Fix:* `AND co."organizationId" = l."organizationId"` in the join, and the same condition on `"Deal"`.

As no code sets that link, the "booked" and "won" figures of these two jobs stay 0 for leads made by the app. That is a wrong figure, not a security problem.

### 5. Low: the platform totals need a platform login, not a super-admin
`services/platform-service/src/routes/unitEconomics.ts:18`. *Read:* the comment at the top says super-admin only, but the router checks only for a valid platform user. The change of a customer's limits at `:102` also writes no `AuditLog` row (CLAUDE.md section 4, rule 7).
*Fix:* add `requireSuperAdmin` after `authenticatePlatform`, or correct the comment; write the audit row with the change.

## Answers
- **Were the old queries open to SQL from outside?** No. Of the ten, only the two searches put a value into the text (*run*): the limit. `Math.max` and `Math.min` always make that a number (*run*). Everything else was already a parameter (*read*).
- **Organisation.** The daily costs take it from the verified session. The coaching figures get it from the session or the job. The four jobs use the id from their own list of organisations. The transcript insert takes it from the call's lead, and the search from the session or the stored call. Calls are limited through their lead (*read*). For contacts and deals see finding 4. The platform totals cover all organisations on purpose.
- **Same meaning.** Casts, conditions, grouping, order and the fixed limit of 200 are the same, and the same `Date` values are passed (*read*). With no outcome the new condition is true for every row, as before; with one it filters as before. The limit is now a parameter. For odd input see finding 1.
- **Places missed.** None in shipped code: the other raw queries in services and `shared` are already tagged, and the frontend has no database access (*run*, search). The unsafe calls left are in `tests/integration/*.check.mjs`, with names and values from the checks themselves. The backup and recovery scripts put settings of the operator into SQL; no customer input reaches them (*read*).
- **Platform totals.** Still behind the platform login, for every route of the router (*read*).

## Checks
The guard test (4), the changed tests of calling-service (56) and campaign-service (9) pass, and the three services typecheck (*run*). I didn't run the full test suite. No off-limits file, migration, dependency, secret or personal data in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
None of the ten old queries could be abused, and the new form keeps it that way. The change is safe to merge. The notes are small: two odd inputs to a search that is switched off, a guard that could be a little stricter, and old comments. Two older points are worth a backlog item: limit the joined contacts and deals to the organisation too, and decide whether the platform totals are for super-admins only.

## After the review (main session)
1. and 2. Fixed. 3. Left for the next schema change. 4. Both joins now require the same organisation, tried on a real database; the missing link is CAL-230.
5. CAL-229.
