# CAL-312 security review: an opt-out isn't lost when a block is removed at that moment

**Verdict: PASS WITH NOTES.** The race is closed, and I found no way in which a block is still lost or weakened. The two notes are small and need no code change that affects behaviour.

Branch `cal-312-suppression-race`, commit 99a1a63 (PR 217), reviewed 2026-12-30 against 305aeea.

Run: notification tests (2,733) pass, type check clean. The old and the new code were tried on a throwaway Postgres with the real client; the database is removed again.

## The trial on Postgres

| Case | Old code | New code |
|---|---|---|
| Block removed between the read and the update | nothing left | the new block is there |
| Removal not finished yet when the update starts | nothing left | waits, then the new block is there |
| Organisation deleted after the read | nothing left | saved as a global block |
| 400 times: a bounce, a complaint, an unsubscribe and a removal of the same address at once | 393 times nothing left, 3 times too weak | always there, always as a complaint; never gave up |

## What was checked

| Question | Result |
|---|---|
| Can a block be weakened? | No. The update still names the reasons it may replace |
| It stops early if the stored reason is stronger. Can that block vanish next? | Only MANUAL blocks can be removed, and MANUAL is never the stronger one. Only deleting the whole organisation removes the others |
| Unknown reason | Left as it is, and still blocks |
| Two global rows for one address | If the row it reads is stronger, it stops and the other row keeps its weaker reason. The old code raised that one too. This changes nothing for the person: any row blocks, whatever its reason, and customers can't remove global rows |
| Deleted organisation | The fallback works, and now also if the organisation is deleted halfway |
| Tenant isolation | Each query names the organisation, or null for a global row |
| Logs | The new error has no address in it |

## What happens when it gives up

This takes five changes in a row. It didn't happen in the 400 rounds.

| Caller | What happens |
|---|---|
| Resend webhook | Answers 500, and the event isn't marked as done, so the next delivery runs in full. The block is saved before anything is counted, so nothing counts twice |
| Unsubscribe link | The person sees "We couldn't unsubscribe you", with the advice to open the link again in a few minutes or to reply with "unsubscribe". True and useful. The link still works |
| One-click button of the mail program | Answers 500. Whether the program tries again is up to it; we don't |
| Reply worker | Tried ten times over about four hours, then once a day for 30 days. The judgement is saved first, so it isn't judged again. If the recipient no longer exists, fixed words decide, with the same result each time |

## Findings

### 1. Low: the comment promises more than is true

`services/notification-service/src/lib/suppression.ts:54`

It says that Resend or the job tries again. For the unsubscribe link and the one-click button nobody does, except the person.

*Scenario:* someone relies on the comment and lets the limit be reached more easily.

*Fix:* name the unsubscribe link in the comment.

### 2. Low: part of the backlog item was dropped

`docs/backlog.md`

CAL-312 also asked for a case on a real database for the audit row that is taken back when a removal finds nothing (CAL-066). It isn't in this commit, and the open item is gone.

*Scenario:* a later change to the removal leaves a false audit row, and no test notices, because the imitated database can't roll back.

*Fix:* add the case to `tests/integration/`, together with the race above, or keep that part open.

## Do the tests prove what they say?

Yes, for the logic: a block that was read but is gone, for an organisation and for a global row, and giving up after five tries. They imitate the race by returning an old row. That real locks behave the same way is shown only by my trial.

## Summary for the human

If someone unsubscribes or complains at the very moment an admin removes a block on their address, the new block is now kept. I tried it 400 times on a real database: the old code lost almost all of them, the new one none. If saving ever fails, the person is told so and can try again. Nothing here sends an email or changes who may be contacted otherwise.

## After the review (main session)

- **1:** fixed: the comment names who tries again, and where only the person can.
- **2:** fixed: `tests/integration/calling-isolation.check.mjs` has both races on a real database, the removal whose audit row is taken back (CAL-066) and the unsubscribe during a removal (CAL-312).

Not rechecked by the reviewer.
