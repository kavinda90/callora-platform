# CAL-224 security review: an older call's late result keeps the score of a newer talk

Branch `cal-224-newest-call`, commit a3dedfd against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. Nothing blocks the merge. Finding 1 is one line and worth doing first.

*Run* means the tests, or the real Prisma client against a local stub that only recorded its SQL. *Read* means by reading only. No database was used.

## Findings

### 1. Low: the "newer talk" check reads the newer calls of all customers
`services/lead-service/src/routes/internal.ts:127-129`. *Run:* Prisma writes `"Lead"."id" NOT IN (SELECT "leadId" FROM "CallLog" WHERE "createdAt" > ...)`, without
the lead inside the subquery. The result is right and nothing of another customer is returned or changed, but each qualification goes through that list twice. No
index starts with `createdAt` or `leadId`, so it gets slower as the call table grows (*read*).
*Fix:* add `leadId: lead.id` inside `none`. An index on `CallLog.leadId` can follow as a backlog item.

### 2. Low: a call that is matched late counts as the newer one
`services/calling-service/src/services/callClaim.ts:409` (not changed here). *Read:* if Vapi's answer to the dial was lost, the call's row is made when its first
webhook arrives, with that moment as `createdAt`. If the lead was called again before that, the older call looks newer: its score is written, and a result of the
real newer talk that comes after it is dropped. Rare.
*Fix:* a backlog item: use the attempt's `claimedAt` as `createdAt` there.

### 3. Low: a newer talk that got no score still holds back the older one
`services/lead-service/src/routes/internal.ts:129`. *Read:* if the newer talk's qualification was refused (token limit, spend cap) or timed out, the older result
is not written either, and the lead keeps the score from before both. The older call still gets its summary. No fix needed; accept it.

### 4. Low, older than this change: the qualified-lead email is never sent
`services/campaign-service/src/workers/callCompletedWorker.ts:287`. *Read:* it needs a score of at least 60, but `services/lead-service/src/services/gemini.ts:77`
limits scores to 1 to 10.
*Fix:* a backlog item with a product decision, because it switches an email on. That email should then also skip an older call whose score was not written.

## Answers

1. **Tenant isolation.** Holds (*read*). The call is looked up by its id and the id of a lead already found within the organisation. Both writes keep the lead's id
   and `organizationId`; the new condition can only prevent a write.
2. **Input.** Only a string is used as `callLogId`; an object is ignored (*run*). Without a known call the route writes as before.
3. **`updateMany`.** The shared client adds its soft-delete filter to neither `update` nor `updateMany`, so a lead soft-deleted while Gemini answers is still
   written, as before. A lead whose row is gone gave a 500 and now gives a 200 with nothing written; no email follows. The filter isn't added inside
   `calls` either, so a soft-deleted newer call would count. No code soft-deletes single calls (*read*).
4. **Transcript filter.** Accepted, and meant as written (*run*): `IS NOT NULL AND NOT IN ('')`.
5. **Races.** Each write is one `UPDATE` with the check inside (*run*). A newer talk is saved as COMPLETED before its own qualification starts, so either the older
   write sees it, or the newer score is written afterwards (*read*).
6. **Milestone.** An older call that qualifies still sets "first qualified lead", once per organisation. That is right: the talk took place.
7. **Demo leads.** Same rule, no email or milestone. Their status is still set by the worker (*read*).

## Tests
They cover a newer talk, a newer talk that ends while Gemini answers, four newer calls that must not count, and an unknown or non-string id. Not covered: a
`callLogId` of another lead. The worker's test proves that the id is sent. All 61 and 14 tests of the two files pass, and both services typecheck.

## Checks
No off-limits file, migration, dependency, secret or personal data in the diff. Quota and spend checks still run before Gemini. Temporary files were removed.

## Summary for the human
The change does what it should: a late result of an older call no longer replaces what a newer talk said about the lead, and customers stay separated. It can be
merged. One added line is recommended first, so that the check reads only this lead's calls. Separately, the email about a qualified lead can never be sent today,
because its threshold is 60 and scores end at 10; that is older than this change and needs your decision.

## After the review (main session)
1. Fixed. The index and 2 are filed as CAL-225. 3. Accepted. 4. Known: CAL-177 waits for the owner's decision.
