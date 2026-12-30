# CAL-066 and CAL-059 security review: a block that became permanent stays, and the smallest setup

**Verdict: PASS WITH NOTES.** The delete can no longer remove a block that a bounce or complaint has just made permanent, and its audit row is taken back with it. The new setting starts no email. One low finding, about the same moment seen from the other side.

Branch `cal-016-compliance-tests`, commit 89d037c (PR 216), reviewed 2026-12-30 against `cal-270-trial-race` (cecc1c4).

Run: calling (1,815) and root (1,792) tests pass, type check of calling-service clean, all checks of PR 216 green. The delete was also tried on a throwaway Postgres database with the real client; the database is removed again.

## What was checked

| Question | Result |
|---|---|
| Is the reason checked in the delete itself? | Yes. Prisma sends one `DELETE` with id, organisation and reason in its filter, not a read followed by a delete |
| What if a complaint is being saved at that moment? | Tried with two connections: the delete waited, then found nothing, and the block stayed |
| Is the audit row taken back? | Yes. The delete runs first; when it finds nothing, the whole transaction is rolled back. No audit row was left |
| Tenant isolation | The organisation comes from the verified token and is in both queries |
| Can the reply domain start an email? | No. It is only read to build and recognise reply addresses. Cold email has its own switch, which `docker-compose.tiny.yml` doesn't set, so it stays off. Empty means as before |
| Is it a secret? | No, it is a public domain name |
| `APP_URL` in the smallest setup | Was already there. A test now makes sure that it and the reply domain stay |
| Docs | The address in the website plan is the one the app uses. The tests for calling hours and number rules that the backlog names exist and run |

## Findings

### 1. Low, not reachable today: a complaint can be lost if the block is deleted first

`services/notification-service/src/lib/suppression.ts:39`

Saving a complaint, bounce or unsubscribe first looks for an existing block. If there is one, it only updates it, and "0 rows changed" counts as normal.

*Scenario:* an admin removes a MANUAL block. An unsubscribe for the same address reads the block just before it is deleted, and updates it just after. Nothing is changed, nobody notices, and the address has no block at all. It could then be emailed again.

No code writes MANUAL blocks yet, so this can't happen today.

*Fix:* if the update changes nothing, read again, and create the row if it is gone. Do this before any code writes MANUAL blocks, which is the condition CAL-066 had.

## Do the tests prove what they say?

The new test shows that the reason is part of the delete. The imitated database can't roll back, so the test can't show that the audit row is taken back. The trial on Postgres did. A case in `tests/integration/` would keep it that way; optional.

When the block was locked in between, the answer is "Suppression not found" although it still exists. The next request gets the right answer, so this is harmless.

## Summary for the human

If someone complains about an email at the very moment an admin removes the block on their address, the block now stays, and the log doesn't claim that it was removed. The smallest server setup now knows the address for replies; that doesn't switch on any email. One rare case in the other direction should be closed before blocks can be added by hand, which isn't possible today.
