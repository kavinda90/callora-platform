# CAL-227 security review: the page says why something was paused

Branch `cal-227-pause-reason`, commit faaeb7d against `cal-200-branch-fields`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. The branch adds no security weakness. Some of the advice is wrong and should be corrected before merging (findings 1 and 2).

*Run* means the tests, or tests in a temporary copy with single lines changed. *Read* means by reading only. No vendor and no database were used.

## Findings

### 1. Medium, new: a customer can't raise the spending limit
`services/notification-service/src/lib/pauseReason.ts:15`. Only the platform's admin page changes it (`services/platform-service/src/routes/spendCap.ts:51`); the customer has no page for it (*read*). This text can appear today, for an outreach sequence with calls.
*Fix:* "Wait until it starts again, then press Resume, or contact us to raise it."

### 2. Medium, new effect of an older line: the spending limit is shown as a billing problem
`services/notification-service/src/workers/coldSendWorker.ts:368` pauses a cold sequence at the spending limit without an action, so the page says the account couldn't send and to check billing (*read*). Only once cold email is on.
*Fix:* pass `"WORK_PAUSED_SPEND_CAP"` there, with a test.

### 3. Low, new: "change the text" has no button
`pauseReason.ts:16,18`. The sequence pages can only add and delete steps, and a cold step that has sent can't be deleted. Edit on a campaign opens the form for a new one (`frontend/src/app/(dashboard)/email-marketing/campaigns/[id]/client.tsx`) (*read*). The spam check can also stop a sequence because of the recipients' own data, not the text (`services/notification-service/src/lib/spamStops.ts:11`).
*Fix:* a backlog item for editing, before these emails are switched on; until then, mention the recipients' data in the text.

### 4. Low, new effect of older lines: two campaign pauses write no row
`services/notification-service/src/routes/emailMarketing.ts:349` (the queue can't be reached) and `services/notification-service/src/workers/emailCampaignWorker.ts:95` (the sender domain isn't ready). The first can leave an older reason showing after a failed Resume; the second shows nothing, against criterion 1 (*read*). Campaigns are off.
*Fix:* write a row in both, before campaigns are switched on.

### 5. Low, new: the tests don't hold everything
`services/notification-service/src/__tests__/pauseReason.test.ts`. All 48 still pass without the check that the status is PAUSED, without the filter on `entity`, without launch and resume in the customer's own actions, and with another text for an action (*run*).
*Fix:* a running sequence with an old row, a row of another entity with the same ID, a pause without a row after a resume, and the exact text of at least the spending limit.

## Answers
- **Tenant isolation.** The item is read with the verified organisation first, and the audit query uses that organisation too (*read*). Without it, three tests fail (*run*).
- **What a reason tells.** Only fixed texts leave the server: no metadata, no actor, no other customer. The shared pool text names no cause (*read*).
- **Detail routes.** They return `pausedReason` and nothing else new (*read*).
- **Other pauses.** Those of campaign-service are for another entity and aren't found. Account deletion writes no row, but the account is closed then (*read*).
- **Equal times.** Rows are ordered by time only. A tie, or a pause between a launch and its audit row, can show no reason or an older one, on the page only (*read*).
- **Cost.** One query for a paused item, none otherwise, with an index on `entity` and `entityId` (*read*).

## Checks
All 2,595 notification-service tests pass. The service and the frontend typecheck (*run*). No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
The change is safe: a customer sees only a fixed sentence about their own sequence or campaign. Two sentences about the spending limit are wrong and take a line each to correct. The rest matters before cold email or campaigns are switched on.

## After the review (main session)
- Findings 1 and 2: the advice for the spending limit is one that customers can follow, and cold email pauses at the limit with the right reason.
- Finding 3: the spam text names the recipients' data. Editing steps and campaigns is CAL-241.
- Finding 4: both campaign pauses write a row.
- Finding 5: tests for the missing cases.
- The reviewer hasn't rechecked these fixes.
