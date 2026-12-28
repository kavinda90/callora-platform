# CAL-120 security review: saving without a change isn't "not found"

**Verdict: PASS WITH NOTES**

Branch `cal-120-empty-edit` (PR #146), commit fedc736, reviewed 2026-12-27 against `origin/main`. The four edits are right and
nobody gets access to more than before. Nothing blocks the merge.
*Run* = tried in a throwaway copy, with a private Postgres 17 where named. *Read* = by reading only.

## Findings

### 1. Low (older): nine more edits still answer 404 when nothing is changed
They pass the request's fields to `updateMany` and treat a count of 0 as "not found":

- `services/calling-service/src/routes/callConfig.ts:178` (availability), `:244` (pricing), `:304` (escalation), `:391` (prompts),
  `:590` (local numbers);
- `services/notification-service/src/routes/emailMarketing.ts:746` (lists), `:1085` (templates), `:1275` (automations, through
  `changeAutomation`);
- `services/crm-service/src/routes/webhooks.ts:258`.

Only the answer is wrong: nothing is changed or shown. *Read*; the count of 0 for an email list is *Run* on Postgres.
*Fix:* the same line, with the date after the request's fields. `LocalPresenceNumber` has no `updatedAt`: look the row up by
id and organisation there when the edit is empty.

The edits of notes and contacts return the count itself, also 0 for another organisation's record, and don't answer 404 at all.
No worker has the problem: they write fixed values, and I found none that passes on a possibly empty edit.

### 2. Low (older): a cold sequence's own settings can change while it starts
`services/notification-service/src/routes/coldEmailSequences.ts:129-150`

The edit of a step repeats the status in the write; the edit of the sequence itself only reads it first. One saved in the same
moment as the launch changes a running sequence. It stays within the organisation. *Read.*
*Fix:* `updateMany` with the status in the `where`, as for the steps (and as in CAL-191).

### 3. Info: one check has no test
`coldEmailSequences.ts:228-229`. The tests stay green without the organisation in the write (*Run*). The look-up just before it
still refuses another organisation's sequence, so this is a second lock without a test.

## The questions

- **Tenant isolation, and 404 for another organisation's record:** unchanged. Each write still names the organisation from the
  session. *Run* on Postgres for the cold step: with only the date, it counts 1 for the owner and 0 for another organisation. The new
  test shows the same for deals and tasks, and that the other record stays as it was.
- **Locked sequences:** still can't be edited, also with an empty edit. *Run* on Postgres: 0 rows for a running sequence, and the
  route then answers 409. The tests fail if the lock is taken out of either write.
- **The date can't be chosen by the caller:** it comes after the request's fields. *Read.*
- **The two test databases:** they now do what Prisma does. *Run* on Postgres: `{}` and only `undefined` fields count 0. The tests
  fail if the date is removed from any of the four routes.
- An empty edit of a deal sends nothing to GoHighLevel. An empty edit of a step is logged with no changed fields.

## Tests run

All workspaces and the root tests passed (`npm run test:all`). The frontend wasn't run: the change doesn't touch it.

## Summary for Kavinda

If somebody opened a deal, a task or a step and saved it without changing anything, Callora said "not found". That is fixed
for these four. Nine other forms have the same small mistake and can be fixed in the same way. Safe to merge.

## After the review (main session)

1 and 2 are filed as CAL-248. 3 stays as it is.
