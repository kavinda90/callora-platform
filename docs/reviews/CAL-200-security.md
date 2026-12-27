# CAL-200 security review: a branch asks only about what is known

Branch `cal-200-branch-fields`, commit 695e4d7 against `cal-182-fair-scoring`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. The branch adds no security weakness, and automation emails stay off.

*Run* means the tests, or tests in a temporary copy with single lines changed. *Read* means by reading only. No vendor and no database were used.

## Findings

### 1. Low, new: no test holds the server's refusal
`services/notification-service/src/routes/emailMarketing/automationSchema.ts:50-51`. Without the refusal of an unknown field or an empty value, all 2,547 notification-service tests still pass (*run*). `tests/branch-fields.test.ts` tests the function, not that saving uses it.
*Fix:* one test that `validateAutomationSequence` refuses the field `plan` and an empty value.

### 2. Low, new: criterion 4 isn't exact for older drafts
`services/notification-service/src/lib/branchFields.ts:22-33`. A draft saved earlier can now take the other branch, and so send another template to the same person: `tag` and `businessName` now read the contact, and capitals and outer spaces no longer count (*run*). The recipient is still the run's own address (*read*).
*Fix:* say so in the plan.

### 3. Low, new: "email" is the run's address, not the contact's
`branchFields.ts:31`. If the contact's address was corrected after the run began, the branch compares the old one (*run*). The email goes to that one too, so it is consistent, but criterion 1 says the contact's.
*Fix:* say so in the plan.

### 4. Low, new: one sentence in the plan isn't exact
`docs/plans/CAL-200-branch-fields.md:3` and `branchFields.ts:2`. A finished campaign does pass data, its `campaignId` (`services/notification-service/src/workers/emailCampaignWorker.ts:574`). It passes no address, so no run starts (*read*).
*Fix:* "no trigger that can start a run passes data".

## Answers
- **Tenant isolation.** The contact is read with the run's organisation, and deleted contacts are left out by the shared client; otherwise the run is cancelled (*read*). Without the organisation in that query, a test fails (*run*).
- **Odd values.** Names of built-in object properties, empty tags in a list and 100,000 long tags do no harm (*run*).
- **Errors in a branch.** They are caught, and the run fails after 12 tries. A branch only goes forwards (*read*).
- **Page and server.** Same fields (*run*), same rule for empty values and same limit of 500 characters (*read*).
- **Does anything start a run?** No. The switch is off in the code, and the only caller passes no address (*read*).

## Checks
All 2,547 notification-service tests and the 18 new root tests pass. The service and the frontend typecheck (*run*). No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
The change is safe to merge. A branch can only ask about the business name, the email address or a tag, and only about a contact of the same customer. The one note worth doing now is the first, a small test. The others are wording in the plan.

## After the review (main session)
- Finding 1: a test that saving refuses an unknown field and an empty value.
- Findings 2 to 4: the plan and the comment say it exactly.
- The reviewer hasn't rechecked these fixes.
