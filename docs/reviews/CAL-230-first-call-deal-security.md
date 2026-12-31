# CAL-230 security review: a deal for the meeting booked in a first call

**Verdict: PASS WITH NOTES.** Deals stay inside one customer, two requests make one deal, and a completed deletion leaves none. Two Low findings, neither blocks the merge.

Branch `cal-230-first-call-deal`, commit `af90f3b` (PR 226, draft), reviewed 2026-12-30 against `origin/main` (`3236543`).

Run: build of `shared`, lead-service and crm-service; type check of lead-service; lead-service tests (305 pass); root tests (1,848 of 1,848 pass, `crash-guard-process.test.ts` included); `lead-isolation.check.mjs` and an own script with the real built code on a throwaway Postgres; nine changed copies of `leadContact.ts` against `qualifyGate.test.ts`, outside the worktree.

Not run: a real call, Gemini, GoHighLevel or email. I didn't run the other real-database checks; CI does.

## What was checked

| Question | Result |
|---|---|
| Tenant isolation | Good. The booking is found and claimed by lead, organisation, status and "no deal yet" (`leadContact.ts:62`, `:73`). The contact was found or made in the same organisation, and the deal gets that organisation. A request that named another organisation made nothing on the real database |
| Two requests at once | One deal. The claim is an update that only matches a booking without a deal, in the same transaction as the deal. Real database: 20 leads, two requests each, 20 deals |
| Organisation deleted meanwhile | No deal is left when the deletion succeeds. The erase removes the bookings before the deals, and the deal's transaction claims the booking first. So either the claim finds nothing, or the erase waits for the deal and then removes it. Both orders were forced on the real database. In 40 deletions run alongside, no deal was left (only 4 deals were made in time, so the forced orders are the better evidence). One rare order makes the deletion fail: finding 1 |
| Opt-out meanwhile | The lead is only linked while `doNotCall` is false (`leadContact.ts:49`), and without a link there is no deal. An opt-out just after it leaves a deal in the CRM, which contacts nobody |
| Private data in logs | None. Only the organisation, the lead's id and an error code (`leadContact.ts:53`). The deal leaves out the booking's notes |
| Does a deal start anything | No. It is written straight to the database. The migrations hold no database trigger, no code emits `DEAL_WON`, and `pushDeal` is called only when a person edits a deal (`services/crm-service/src/routes/deals.ts:105`). Read in the code, not run |
| Costs, auth, webhooks, secrets, raw SQL | Not touched |

## Findings

### 1. Low: in a rare order, the new transaction can make an organisation's deletion fail

`services/lead-service/src/services/leadContact.ts:70`

The organisation's deletion mark is read without a lock. If the deletion starts after that read, and its erase runs between the claim and the insert of the deal, the two wait for each other: the insert for the contact, the erase for the booking. Postgres then ends one of them.

*Scenario:* forced on the real database with a pause of half a second between claim and insert. Postgres ended the erase, `deleteOrganization` failed at the step "erase", and the deal stayed. The failure is reported, and the deletion has to be repeated to erase the data. Without the pause it didn't happen in 40 deletions: the mark, the answer from billing and the start of the erase must all fit between neighbouring statements.

*Fix:* read the organisation with a tagged `$queryRaw` and `FOR SHARE`, as `services/notification-service/src/routes/emailMarketing.ts:1354` does. The deletion then waits for the deal before it sets its mark.

### 2. Low: a deal that fails once is never made, and the log says something else

`services/lead-service/src/services/leadContact.ts:49-53`

The lead is linked first. If a deal then fails, the lead already has its contact, so `linkContact` doesn't match it again. Later bookings in the same loop are skipped too. The log line says "qualified lead has no contact", although it has one.

*Scenario:* the database is briefly unavailable after the link. The meeting and its task are there, the deal is missing for good, and the log points to the wrong problem. No data leaks and nobody is contacted.

*Fix:* catch the failure per booking, with a message of its own ("booked meeting has no deal"). If it should repair itself, also look for bookings without a deal when the lead is already linked.

## Notes

- A deal is only made for a lead judged qualified. A meeting booked in a call that isn't judged so, or by someone who opted out before the link, still has a task and no deal.
- No code sets a booking to cancelled yet, as noted in `docs/reviews/CAL-230-security.md`. So a meeting that was cancelled elsewhere still gets a deal.
- A contact with a deal can't be deleted until the deal is deleted (`services/crm-service/src/routes/contacts.ts`). That now applies to these contacts too, as for any other deal.

## Do the tests prove what they say?

Yes, with one gap. Without the feature, two of the new tests fail. Taking out the status, "no deal yet", organisation or lead condition, the check of the claim, the deletion check, or the transaction makes at least one test fail each time.

The gap: with `if (count)` at line 50 removed, all tests still pass. That condition stops a deal for someone who opts out just before the link. A test that sets `doNotCall` just before the lead is linked, with a booking present, would cover it.

The four "none for one that..." cases also pass without the feature, which is normal for such tests.

## Summary for the human

When the AI books a meeting in the first call with a lead, the customer now also gets a deal for it, as soon as the lead has become a contact. The deal stays with the right customer, is made only once, and starts no email, call or transfer to another system. When an organisation is deleted, its deals go too. In one very rare order the deletion can stop with an error and has to be repeated, and a deal that fails once isn't made later. Both are small and can be fixed now or afterwards.

## After the review (main session)

1. Fixed: the organisation is read with `FOR SHARE`, so a deletion waits for the deal. `lead-isolation.check.mjs` now makes such a deal on a real database, also with two requests at once and for a deleted organisation. The rare order itself wasn't forced again.
2. Fixed: a failure is caught for each booking and has its own log line; later bookings go on. A deal that failed still isn't made later: the meeting and its task are there.
3. The test for someone who opts out just before the link is added.

Not rechecked by the reviewer.
