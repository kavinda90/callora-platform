# CAL-237 security review: only admins register or delete a sender domain

Branch `cal-237-domain-admins`, commit 839f29d against `origin/main` (with CAL-234 and a note on CAL-212). Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged.

*Run* means the service's tests, also in a temporary copy with single lines changed. *Read* means by reading only. No vendor or real database was used.

## Findings

### 1. Low: two promises have no test
Both were broken in the copy, and all 373 tests in the two files still passed (*run*):
- the role check placed after the rate limit (`services/notification-service/src/routes/coldEmailDomains.ts:76`, `:161`). A member's refused attempts would then use up the admins' limit;
- Resend's raw error in the operator's log line (`services/notification-service/src/routes/coldEmailAdmin.ts:86`). The new test checks only the answer.

The code is right today.
*Fix:* let the limiter mock count its calls and expect none after a refusal; use the existing `spyLogs()` in the operator test.

### 2. Low: the CAL-212 note says too much
`docs/backlog.md:92` says the scan would "pause all of that customer's numbers and stop their calls". It pauses only local-presence numbers (`services/calling-service/src/services/numberReputation.ts:121`, `:189`). Calls then use the customer's main number, or the pool in pool mode (`services/calling-service/src/services/vapi.ts:107-145`). They stop only if there is neither. *Read.* The rest of the note is right, and so is its advice.
*Fix:* "would pause all of that customer's local numbers; calls stop if they have no other number".

## Answers
- **Role.** From the signed session, and it must match the user's row on every request. Nothing in the request can set it (*read*).
- **Other ways.** None found for a member: the only other route that registers a domain needs the operator's token, and no other route deletes one (*read*).
- **Order.** The refusal comes before the domain limit, the validation, the database query for the domain and Resend. Only the gateway's general limit comes first (*read*). No request to Resend after a refusal, and removing either check fails a test (*run*).
- **Operator's route.** Fixed error and Resend's status number (*run*). The log holds only safe fields (*read*).
- **`emailConcurrency`.** Updates no longer write it, so stored values stay. New rows get the schema's default of 5, as before. Nothing else in the code uses it (*read*).
- **Frontend.** Both pages show the refusal's text (*read*).

## Checks
373 tests in the two notification-service files and 29 in platform-service's `changeAudit` pass; both services typecheck (*run*). The frontend's packages aren't installed in this worktree, so its typecheck proves nothing here. No off-limits file, migration, dependency or secret in the diff.

## Older than this branch
- **Low:** `services/notification-service/src/routes/coldEmailAdmin.ts:134`: the operator's page for one domain still returns Resend's own error body. *Read.* Fix: a fixed text, as in the registration route.
- **Low:** any member or viewer can still add, change and delete a domain's mailboxes (`coldEmailDomains.ts:227`, `:280`, `:297`). *Read.* Fix: decide who may; if admins only, use `adminOnly` there too.

## Summary for the human
The change does what it promises: a member who isn't an admin can no longer register or delete a sender domain, and the operator's registration route no longer passes on Resend's text. The notes are two missing tests and one backlog sentence that overstates a risk. Whether every member may manage mailboxes is a separate product question.

## After the review (main session)
1. Both now have a test. 2. The note is corrected.
Older points: the operator's page for one domain no longer returns Resend's text either. Who may manage mailboxes stays as it is; it is a product decision.
