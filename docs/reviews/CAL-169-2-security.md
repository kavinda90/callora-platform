# CAL-169 PR 2 — security review

Branch `cal-169b-reset-while-off`, `git diff 3be90fa..f515d37`. Reviewer: security-reviewer · 2026-12-26
Plan: `docs/plans/CAL-169-email-claims.md`, section 4 and PR 2

**Verdict:** PASS WITH NOTES

While marketing email is off, the timer stops everything stored that could start by itself. It touches nothing else. The findings are small, and none has to stop the merge. No off-limits file, migration or dependency is touched.

"Run" means I ran it: the built `io` bundle in a scratch copy, on Postgres 17 and Redis, with a fake Resend. "Read" means I only read the code.

## Findings

### Low

**1. New: one row that can't be changed keeps everything after it running.** `services/notification-service/src/lib/marketingReset.ts:19, 28, 34`

The loops have no error handling of their own. The first error ends the whole run, and campaigns come before automations.

- *Run:* a trigger refused every change to organisation A's campaigns. After several rounds, B's campaigns were still `SENDING` and `SCHEDULED`, and both organisations' automations and runs were still active.
- **Failure case:** such an error lasts until someone reads the report. If a switch is turned on meanwhile, B's old automations start. I know of no real cause today, and each round reports the error, so this is unlikely.
- **Fix:** catch and report per campaign and per organisation, and handle campaigns and automations separately.

**2. New: a scheduled campaign can no longer be deleted.** `services/notification-service/src/routes/emailMarketing.ts:239` (older check)

Only `DRAFT` and `SCHEDULED` campaigns may be deleted (read). The timer makes a scheduled one `PAUSED`. The customer can still edit it, but can't delete it, and can't start it either while the switch is off.

- **Failure case:** a customer wants to remove an old campaign for good and gets a 409.
- **Fix:** also allow deleting `PAUSED`. PR 3 changes this file anyway.

**3. New: gaps in the tests.** Nothing notices if the reset skips campaigns or automations that were deleted. The code is right today, and it matters: without the reset, two deleted ones did start (see below).
- **Fix:** add a deleted campaign and a deleted automation to `marketingReset.test.ts`.

### Notes, no change needed

- **Before a switch is turned on, look at the database.** The rule "never in the same deploy" is only a comment. Three counts prove that the reset has worked: campaigns that are `SENDING` or `SCHEDULED`, runs that are `RUNNING`, and active automations. All must be 0. Put this in the go-live list.
- **Old `dispatch` jobs with a later date survive in Redis.** After the switch they find a paused campaign and put themselves back every 30 seconds (run). They send nothing. But if the customer then resumes the campaign, the old and the new job both run, which can mail people twice (section 1 of the plan). PR 3 removes this, so it must come before the switch, as planned.
- **An old `batch` job** isn't stopped by the status `DRAFT`. I had to create one by hand to see it send. While the switch is off, waiting batches are thrown away, so none should be left. PR 3 removes them.
- **Deleted campaigns, older** (read): the send and resume routes don't look at `deletedAt`. A person would have to press the button. For PR 3.

## The questions

**1. Can anything stored still start by itself?** Run: seven campaigns and six runs in different states, also deleted ones, with a waiting job for each. Then I turned both switches on.

| | Reset ran before | No reset |
|---|---|---|
| `SENDING` campaigns, one of them deleted | `PAUSED`, nothing sent | **both sent** |
| `RUNNING` runs, one of a deleted automation | `PAUSED`, nothing sent | **both ran** |
| `SCHEDULED` campaigns | `PAUSED` | stay `SCHEDULED` |
| Active automations | 0 | 2 |

- Other statuses, such as `CANCELED` or `running` in small letters, never start: the worker asks for exactly `RUNNING`.
- While a switch is off, no route or trigger writes a state that starts something: send, schedule, resume and switching on answer 409, and `enqueueAutomationRun` does nothing (read). crm-service, the only other service that writes these tables, only stops things.
- Paused runs can't be resumed by any route.

**2. Does it change something it shouldn't?** No. Every write names the organisation of the row and the state it expects. Only the status or `active` changes; dates, texts and steps stay. Cold and outreach sequences aren't touched. A switch that is on is left alone. If a customer acts at the same moment, or two processes run, only one change counts and there is one audit row (read).

**3. Cost** (run, 100,000 campaigns with 5,000 running, 2,000 organisations, 1,000,000 runs with 200,000 running):

| Round | Time |
|---|---|
| First | 6.2 s, 225 MB in use |
| Later | 0.06 to 0.13 s |

There is no index on the status alone, but this is far above today's size. The reset runs last, so the claims are always handled first.

**4. Deleting an organisation (CAL-070):** no clash. The deletion stops the same rows itself and works with `PAUSED` ones. A run the timer paused first stays `PAUSED` instead of `CANCELED`; both are final. The timer never starts anything again and holds no lock between its statements. The audit rows contain no personal data (read).

## What was run and what was only read

- **Run:** the crash check (100 of 100, 56 s); `npm run test:all` (passes); the cases above; six breaks of this part. The unit tests noticed three. They missed the two of finding 3, and the timer not calling the reset; the new case in the crash check covers that one (read).
- **Only read:** the routes, the deletion, and the fixes, which I didn't try.
- **Not checked:** the pages in a browser, Linux memory, CI on GitHub, and which rows production really holds.

The databases, Redis and the scratch copy are deleted.

## Summary for the human

This part does what it should: with marketing email off, old campaigns and automations are stopped every minute. When I then turned the switches on, none of them started, while without this change they did. Nothing of other kinds is touched. Two small things are worth fixing: one broken row can keep the rest from being stopped, and customers can no longer delete a campaign that was scheduled. Before a switch is ever turned on, check with three simple counts that nothing is left running.

## After the review (main session)

- **1 fixed.** Errors are caught and reported per campaign, per organisation and per table; the rest is still stopped.
- **2 fixed.** A paused campaign can be deleted, on the page too.
- **3 fixed.** Tests for deleted campaigns and automations.
- The three counts before a switch is turned on, and the note about old `dispatch` jobs, are in the backlog (CAL-169).
- **Checked by security-reviewer (84c82b3): all three findings are closed.** Read, and the new tests pass; the timer now goes on after a failure per campaign, organisation and table.
