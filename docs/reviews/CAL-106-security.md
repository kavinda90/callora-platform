# CAL-106 — security review

Branch `cal-106-late-erase`, commit 5a6ce59 vs origin/main (f98f17a) · Reviewer: security-reviewer · 2026-12-26
Plan: `docs/plans/CAL-106-late-erase.md`

**Verdict:** PASS WITH NOTES

The daily job can't erase a customer who isn't deleted, and the second check in the webhook loses nothing that must be kept. One test is missing for the check that protects a customer whose deletion was called off; add it before merging. No off-limits file, migration or dependency changed. *Run* means I ran it; everything else is by reading.

## Before merging

### Medium
**1. No test notices if the job stops checking that the organisation is still marked as deleted.** `services/crm-service/src/services/orgDeletion.ts:87`.
*Run:* I removed the `gdprDeletedAt` check from `eraseLateRows`. The unit tests and the real-Postgres check both still pass, because their unmarked organisation has no `GDPR_DELETE` record either, so the other check refuses it.
*Why it matters now:* an operator can call a deletion off by clearing the mark, and the record stays. Until now nothing ran again by itself. With the daily job, this check alone keeps such a customer from being erased the next morning. The code is right today (*run*, see below).
Fix: in the scenario "eraseLateRows: refuses unmarked and unfinished", add an organisation with a `GDPR_DELETE` record and no mark. Run `eraseRecentlyDeleted` and expect it unchanged.

## Before go-live

### Low
**2. The job runs at 04:45 local time, not UTC.** `services/crm-service/src/workers/index.ts:41`.
*Run:* on this machine the next run was set for 11:45 UTC. Nothing sets a time zone in the compose files or Dockerfiles, so a server on UTC runs it as planned. On any other it moves, and can fall into working hours.
Fix: add `tz: "UTC"` to `repeat`.

## Later

### Low
**3. Lead enrichment that was running still stays for good.** `services/lead-service/src/routes/internal.ts`, the background block after `lead.create`.
A lead saved just before the deletion is enriched afterwards. `enrichmentJson`, `industry` and `scoreReason` are written back, and no erase clears them. The plan leaves this to CAL-121, but a check costs one line.
Fix: check `isOrgClosed` before that update, and clear the three fields in CAL-121.

**4. Other late rows stay too, because no erase covers their tables.** For example a call signal with a spoken sentence, a cold-email reply, a booking note or a call score. All of these check for a closed organisation first, so only work that is running at that moment can add one. The same rows from before the deletion stay as well: that is CAL-121, which must ship before real customers. When it does, `eraseData` has to cover them, and then the daily job does too.
Transcript search is off. Before it is switched on, check again just before `CallEmbedding` is written: the words are read seconds earlier.

**5. If Redis is emptied while crm-service runs, the schedule is gone until the next restart.** The schedule is only stored at start. Fix: none needed now; mention it where Redis recovery is described.

**6. Three settings can be removed without a test failing** (*run*): the retries, the longer lock and `watchWorker`, which reports a failed job. Fix: check the options passed to `Queue` and `Worker`, and that the worker is watched.

## Answers

**1. The wrong organisation?** No. An organisation needs both the mark and a `GDPR_DELETE` record of its own, read again under a lock, and every statement is limited to its id.
*Run on Postgres, with rows I forged:*

| Organisation | Result |
|---|---|
| Marked, with a record | erased |
| Not marked, with a record | unchanged |
| Marked, only `GDPR_DELETE_REQUESTED` | unchanged |
| Named only in `targetOrganizationId` | unchanged |
| Record without an organisation, or with an unknown one | nothing happens |

No route takes the audit action from a request.

**2. The job**
- **Long erase:** BullMQ renews the lock while the job runs, so five minutes isn't a limit. The erase waits for the database and doesn't block the process.
- **Two processes and a restart (*run*):** one schedule, with one next run.
- **Redis away at start (*run*):** the schedule is stored once Redis is back, and the service keeps running.
- **Failure (*run*):** the others are still erased, and the job is tried again and reported.
- **Stopped halfway:** the open transaction is rolled back and the job is picked up again later. Erasing twice is harmless.
- **Data:** the job holds `{}`. The stored failure is "late erase failed for 1 of 4 deleted organisations". The log has the organisation id, the error's name and its code, and no row text.

**3. What stays for good:** findings 3 and 4. A report more than 30 days late stores no words, because the first check refuses it. Opt-outs go on for a closed organisation and are kept, with the number, as D-011 says. Prompt statistics and the talk ratio hold no words.

**4. The second check in the webhook:** the opt-out is saved before it, and the status, duration, cost and tokens are in the save just before it. Only the transcript and summary are replaced. If that replacement fails, Vapi gets a 500, and the daily job removes the words. A deletion marked after the check erases later than the save, so the plan's reasoning holds.

**5. Tests:** of 14 parts undone, 10 are noticed by the unit tests or the Postgres check. The other four are findings 1 and 6.

## What I ran
- Unit tests in a copy: crm 288, lead 187 and calling 860, all pass.
- `tests/integration/org-deletion.check.mjs` on a Postgres I started: passed. The tables came from the schema, not the migrations, because pgvector isn't installed here.
- The built worker against a Redis and that Postgres, both on their own ports: late start, second process, restart, forged records, a failing organisation.
- 14 parts undone. The copy and both servers are removed.
- Not run: a process killed during an erase, an erase of several minutes, and an emptied Redis.

## Summary
The daily job closes the gap that a restart left, and it only touches organisations that are both marked and recorded as deleted. Before merging, add the one test that protects a customer whose deletion was called off, because the job now runs by itself every day. Before go-live, set the schedule to UTC. The words that remain after a deletion, such as call signals and email replies, belong to CAL-121, which has to ship before real customers.

## After the review (main session)

**1, 2, 3, 6** fixed with tests. **4** is noted in CAL-121. **5** accepted: the next restart or deploy brings the
schedule back, and each pass covers 30 days.
