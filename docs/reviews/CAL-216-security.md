# CAL-216 security review: unread replies are queued again

Branch `cal-216-unread-replies`, commit dbb5298 against `origin/main` (88f9b69). Reviewer: security-reviewer, 2026-12-26.
No separate plan: the backlog row and the commit describe it.

**Verdict:** PASS WITH NOTES. Nothing blocks merging. Finding 1 is a one-line fix, best made in this branch.

*Run* means the real functions with a fake database, queue and Gemini. *Read* means by reading only.

## Findings

### 1. Low: a day later, the limit per person no longer works
`services/notification-service/src/workers/coldReplyWorker.ts:163-168`. The limit of 5 replies a day counts the last 24 hours from *now*. Until this
branch a reply was read within hours; now it can be weeks old, and then its neighbours aren't counted. *Run:* nine replies from one person: read on time,
Gemini isn't asked; read two days later, Gemini is asked and the From address is blocked too, which the limit is there to prevent. It takes an outage
in which such replies stay unread. The budget check still limits the cost, and a block stays within the organisation.
*Fix:* count from the reply's own time: `receivedAt: { gte: reply.receivedAt - 24 hours, lte: reply.receivedAt }`.

### 2. Low: a slow queue holds up the rest of the sweep
`services/notification-service/src/workers/emailSweep.ts:145-153`, `unreadReplies.ts:34-38`. The daily round runs under the sweep's `busy`, with 10 seconds
per reply but no limit for the whole. *Run:* 400 replies at 9 seconds each: one sweep in 30 minutes instead of 30, so claims don't expire, and
campaigns without a job aren't paused meanwhile. It takes a queue that is very slow but not away. A queue that is away ends the round after 10 seconds.
The loop also goes on after the shutdown has begun (*run*); the process still exits within 20 seconds (*read*), and a repeated add does nothing.
*Fix:* give the round a `busy` of its own, and leave the loop when `stopping.aborted`.

### 3. Low: a reply whose recipient is gone is marked as read, also an opt-out
`coldReplyWorker.ts:154-158`. *Run:* a clear request to stop, no recipient: nothing is blocked and `handled` is true. On main it was lost too, but stayed
visible as unhandled. *Read:* no code deletes a recipient today, so this needs a deletion by hand or a later feature.
*Fix:* before marking it, if the words ask to stop, block the address of the send (`ColdSend.email`) for the organisation.

### 4. Low: failed jobs pile up, and after 30 days nobody is told
`unreadReplies.ts:13`, `:37`; `lib/queue.ts:94`. *Read:* failed jobs are kept for good, and each day has a new id, so one reply can leave 30 of them in Redis
(they hold only the reply's id). Each failed try is reported, but once a reply is 30 days old the reports stop and it stays unread.
*Fix:* `removeOnFail: { age: 2 days }` for these jobs, and report the number of unread replies older than 30 days.

## Answers

1. **Never found, or blocking others.** Every unhandled reply of 5 hours to 30 days is found. The original job's waits add up to 4.3 hours, so 5 is enough.
   No reply's id can make the queue refuse the job. Above 10,000, the rest waits a day; the same ones come first again only if they keep failing.
2. **Job ids.** Today's id that waits, is done or has failed: the add does nothing, and tomorrow has a new id. Lost with Redis: a restart queues it again.
   Around midnight (UTC) a restart can queue a reply under two ids; see 5.
3. **Database.** *Read:* no index serves this query. It walks the primary key, so with few unread replies it reads the whole table, once a day and per
   start. Fine at today's size. If it grows large: a partial index on `receivedAt` where `handled` is false.
4. **Many processes, organisations, tenants.** Each process asks the database, and the shared ids leave one job. The sweep works for all organisations on
   purpose and passes on only the reply's id; the worker takes the organisation from the stored reply. One that is being deleted or gone: marked as
   read, without Gemini.
5. **Two jobs for one reply.** *Run,* all six classifications at the same moment: counters go up once, one block per address, one task and one deal.
   Gemini is asked twice, and if the answers differ, an opt-out in either one counts. *Read:* on Postgres the second transaction waits for the first and
   then finds nothing to do; if the first fails, `handled` is undone with it. A second new contact is refused by the unique phone rule.
6. **What a late try does to a person.** It can only stop or delay emails: without `paused` nobody is resumed. An automatic answer puts an active
   person's next email 7 days off from the try. Another answer also stops an outreach sequence that began after it. An interested reply gets its task and
   deal even if the person's emails had ended; no email or call follows from that.
7. **Gemini cost.** The answer is saved before anything else, so later tries don't pay again. The budget check comes before each request.

Off-limits files: none changed. No secrets, migrations, dependencies or new personal data in logs (only a count).
*Run:* all 2,221 tests of notification-service pass, and it typechecks.

## Summary

Replies that were never read are now tried again every day for 30 days, so an outage or a lost queue no longer swallows a request to stop. Trying again
can't send an email, count twice or cross into another organisation. The four notes are small. The first is worth fixing now, because the limit per person
was added in CAL-181 for a reason and a late reading goes around it; the others can follow.

## After the review (main session)
All four are fixed: the limit counts back from the reply's own time; the round runs beside the sweep and stops at a shutdown; a clear opt-out still blocks the address we wrote to when the recipient is gone; failed jobs are kept for two days, and replies unread for over 30 days are reported daily. The reviewer hasn't looked at these fixes again.
