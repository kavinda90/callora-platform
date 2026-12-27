# CAL-041 security review: one reply per inbound email

Branch `cal-041-inbound-replies`, commit 0055683 against `origin/main` (9b263a9). Reviewer: security-reviewer, 2026-12-26.
No separate plan: the backlog row and the commit describe it. CAL-048 is closed with it.

**Verdict:** PASS WITH NOTES. Nothing blocks merging. Finding 1 must be fixed before CAL-031; it is one line, best made in this branch.

*Run* means the real routes and reply worker with a fake database, queue and Gemini. *Read* means by reading only. No real Postgres was used.

## Findings

### 1. Medium once replies have a text (CAL-031), no effect today: a different text is taken for the same email
`services/notification-service/src/routes/coldEmailInbound.ts:62-65`, `:231`. The key holds the send, Message-ID, From and subject, not the text. *Run:*
two events that agree on those four, the second with a request to stop in its text: it is answered 200 as a duplicate and stored nowhere. On main it was
stored. It takes a mail program that repeats a Message-ID. Resend's events carry no text yet, so today such a request isn't seen either way. But the
backlog now says that nothing but the approval blocks CAL-031.
*Fix:* add `bodyText` to the key; it is already computed above, and an empty one changes nothing. Write in the CAL-031 row that the text must be fetched
before the claim, or that a duplicate's text must be compared with the stored one.

### 2. Low, also only with a text: of two replies at the same moment, the second is treated as late
`coldEmailInbound.ts:263`. *Run,* both events having read the person as active: an out-of-office reply pauses them, and an interested reply gets
`late: true`, so it makes no task or deal. On main it made one. An opt-out is not affected: late replies are read for it.
*Fix:* return `{ late: false, paused: false }` there. The person was still active when the reply came in; `paused` alone decides who may resume.

### 3. Low: the test for two different replies never reaches the new condition
`services/notification-service/src/__tests__/coldEmailInbound.test.ts:803-813`. *Run* with a trace in a copy of the route: the branch for "another reply
paused them first" (`coldEmailInbound.ts:263`) isn't entered. The first event finishes before the second reads the person, so the ordinary `late` check
gives the expected result, and main's unconditional update would too.
*Fix:* hold both events at the sequence lookup until both have read the person, then assert the count and flags.

### 4. Low, older than this branch: a reply can miss the pause while an out-of-office resume is running
`coldEmailInbound.ts:257`; `workers/coldReplyWorker.ts:244-249`. *Run:* a reply that read the person as paused just before the worker resumed them is
stored as late, and the person stays active, so the next step is still sent. An opt-out still stops everything when it is read.
*Fix:* drop `|| late` at `:257`, so that the conditional update decides. A small gap stays between the worker's check and its write; closing it needs both
in one transaction that locks the person's row.

## Answers

1. **Lost replies.** Apart from finding 1, none found. The claim and the reply commit or roll back together (*run*). A duplicate gets its 200 only after the
   storing event has committed; if that one rolls back, the duplicate stores the reply itself. If the storing event stops after its commit, its own
   retry queues the reply, and without a retry the daily round for unread replies does (*read*). An unmatched email makes no claim. A sender who repeats a
   Message-ID can only hide their own reply to that one send. Without a Message-ID nothing is claimed, so duplicates are kept rather than lost.
2. **Postgres** (*read*). At READ COMMITTED, `ON CONFLICT DO NOTHING` waits for the uncommitted claim: 0 rows if it commits, an insert if it rolls back. The
   conditional update checks the status again after its wait. The claim is the first lock, so a waiting duplicate holds nothing. Order: claim, reply, person,
   sequence, as in `lib/coldSendEvents.ts`. The classify worker's writes to the person and the sequence are single statements. The send worker locks the
   sequence before the person (`workers/coldSendWorker.ts:508-515`), so a deadlock with a reply is possible, as on main. Postgres ends one side, and both
   try again, so nothing is lost. The transaction is now interactive: 2 seconds to get a connection and 5 to finish, else 500 and a retry. CAL-047 covers this.
3. **Isolation and ids.** The key starts with the verified send, so a claim can't reach another organisation (*run*, the branch's test). All writes use rows
   that were checked against the send's organisation. The prefixes `inbound-mail:`, `inbound:` and `email:` can't collide. The claim holds only a hash.
4. **Flags.** Exactly one reply gets `paused: true`, and the person counts once (*run*; main counted twice). Two out-of-office replies at the same moment:
   the person resumes only if the one that didn't pause is read first, otherwise they stay stopped (*run*). Main resumed them in both orders. This errs on
   the side of fewer emails; no fix needed. A retry after a failed queue has no flags, as before.
5. **Fake database.** For one row with an id, `createMany` gives the same count as Prisma. It runs one transaction at a time and shows uncommitted rows to
   others, so it can't prove the waiting in answer 2. It also checks only `id`, which is the table's only unique column.

**CAL-048:** confirmed. Both routes log errors only through `describeVendorError` (`coldEmailInbound.ts:279`, `resendWebhook.ts:218`). *Run:* a database
error with marked text in its message and details: only the name, code and a fixed reason are logged, in both routes.

## Checks
Notification-service: typecheck clean, 2,240 tests pass. No off-limits file, migration, dependency or secret in the diff. Signature check, raw body, opt-out
handling and spending checks are unchanged. Temporary probes were removed.

## Summary for the human
The change does what it says: an email that Resend reports several times is stored, counted and read once, and no crash or queue failure was found that
loses a reply. It can be merged. One line should be added first, or at the latest before the text of replies is fetched (CAL-031): the text belongs in the
key, or a request to stop could be dropped as a duplicate. The other points are small.

## After the review (main session)
1. Fixed: the text is part of the key, and the CAL-031 row says that it must be fetched first.
2. Fixed: losing the pause doesn't make a reply late.
3. Fixed: both events now read the person before either one stores anything.
4. Fixed: the pause depends only on the status inside the transaction. The small gap in the worker stays.
