# CAL-163 security review: our own emails end in time and say what is known

Branch `cal-163-email-timeouts`, commit f61bafb against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged.

*Run* means the tests of both services, nodemailer against slow local mail servers, and changed copies in a temporary directory. *Read* means by reading only. No database or vendor was used.

## Findings

### 1. Low, new: a digest email that certainly wasn't sent can be marked as maybe sent
`services/campaign-service/src/workers/coachingDigestWorker.ts:120-123`. If notification-service refuses the connection, nothing was sent, but `emailedAt` is set (*read*). The same happens if the mail server never greets, which `send.ts` answers with 502 (*run*). A second run in that week then skips the email. Nobody gets it twice, and the digest can be opened.
*Fix, optional:* pass `false` when the error's cause is `ECONNREFUSED` or `ENOTFOUND`.

### 2. Low, new status, older rule: the operator's audit row says "not sent"
`services/platform-service/src/routes/emails.ts:116`. A 502 is stored as `ok: false`, though the email may be out. When there is no answer at all, the same route leaves the outcome open (*read*). The operator does see the explanation.
*Fix:* for 502, store `upstreamStatus` without `ok`.

### 3. Low, older: the send goes on after the limit
`services/notification-service/src/lib/email.ts:83`. The limit ends our wait, not nodemailer's work. A slow server took the message 4 seconds after our answer (*run*), so "may have been sent" is right. The connection stays open until nodemailer ends it.
*Fix, optional:* close the connection at the limit, or say in the plan that it stays open.

## Answers
- **Leftovers.** The timer is cleared, and a send that fails after the limit causes no unhandled rejection (*run*).
- **Sent twice?** No caller of `/internal/send-email` tries again: auth, billing, dunning, trial, qualified lead, anomaly and operator emails only log or pass on the answer. The test send isn't repeated by the web app; it shows the explanation (*read*).
- **Spend cap and usage.** Unknown keeps the reservation and the unit. A refusal gives the reservation back, as before (*run* for the unit, *read* for the reservation).
- **Private data.** The new answers, the `UNKNOWN` row and the digest's reason hold fixed text or a status code only (*read*).
- **Who reads a digest's `status` and `emailedAt`.** The worker, the analyzer and the coaching pages. The pages open `READY` and `EMAILED`, so the digest can now be read. A new digest for the same week keeps `emailedAt` (*read*).
- **The plan.** Its claims hold, with one limit: the 12 seconds cover the mail step. The checks before it come on top (*read*).

## Checks
The 51 notification-service and 45 campaign-service tests in the three changed files pass, and both services typecheck (*run*). Without the limit, two tests fail; without `emailedAt`, two others fail (*run*). No test covers the reservation in the unknown case. No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
The change is safe to merge. Our own emails now get an answer in time, the answer is honest when an email may be out, and nothing sends it a second time. The notes are small: in an outage a coaching email can be skipped, and an operator's audit row can say "not sent" too firmly.

## After the review (main session)
- A digest whose email had no connection at all isn't marked as maybe sent any more. A mail server that never greets still counts as unknown.
- An operator's audit row names no outcome for a 502.
- The plan says that the billing checks come on top of the 12 seconds.
- Not changed: a send that goes on after the limit ends when nodemailer ends it.
- The reviewer hasn't rechecked these fixes.
