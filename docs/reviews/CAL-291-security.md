# CAL-291 security review: late cards and calls of a deleted customer

**Verdict: PASS WITH NOTES.** Nothing can be charged, called or shown for a deleted customer because of the kept claims. Fix finding 1 before merging: for some calls the phone number stays in a second column for up to two days, although the code says it is removed.

Branch `cal-291-after-deletion`, commit ccc9c69, reviewed 2026-12-30 against its parent edc5928 (CAL-309, PR 210).
Run: all tests of calling-service (1,811), crm-service (401, 5 skipped), billing-service (941), campaign-service (651) and the root tests (1,782), all pass; type checks of calling-service and crm-service, clean.
Not run: `tests/integration/org-deletion.check.mjs`, which needs a real database. Real requests to Stripe and Vapi weren't made either.

## What was checked

| Question | Result |
|---|---|
| Can a kept claim start a call or an email? | No. The sweep only turns it into "unknown". No worker dials from a claim, campaigns are cancelled, outreach is erased, and a closed organisation can't call |
| Usage and spending | Nothing new is taken. If a call certainly wasn't made, its unit is given back, as before |
| Judging missed calls | Not touched: it reads claims of another kind and leaves out organisations that are being deleted |
| Shown to anyone | No. The customer can't sign in any more, and the pages that read claims are per organisation |
| Late report | The result and the cost are saved, no words. No follow-up, email, GoHighLevel note or outreach step |
| Opt-out in such a call | Still saved. The lead is marked first. For the shared list the number comes from the event, or from Vapi if the event has none; the empty text in the claim is skipped correctly. If no number is found, Vapi is told to send the report again and an error is reported |
| Deletion called off | The pass does nothing, and billing isn't asked. If it is called off in between, billing checks the mark itself and refuses |
| Stripe or billing down | Each customer is handled alone, and the erase in the database comes first. The others and the records with an end date still run. The job fails visibly and runs at most three times a day, for 30 days |
| Repeating at Stripe | Safe: subscriptions that are over and cards that are gone count as done. More cards than fit in one request are finished on the following days |
| Tenant isolation | Good. Every statement has the organisation's ID, which comes from the deletion's own record |

**The chain up to Vapi closes:** the claim keeps its ID, the first event finds it and creates the call's row, the next daily pass redacts that row, and `deletedCalls.ts` then deletes the call at Vapi, after one hour with a result or two days without. Because claims are at most a day old, all of this fits into the 30 days. A call for which no event ever arrives still can't be found and stays at Vapi. That was so before.

## Findings

### 1. Medium: the phone number stays in the claim's step key
`services/crm-service/src/services/orgDeletion.ts:433`, `services/calling-service/src/services/callClaim.ts:254`

Only `destination` is emptied. The step key of an outreach or demo call contains the number as well; `shared/src/claims/index.ts` warns about that. Campaign calls aren't affected.
*Scenario:* a customer deletes their account while an outreach call has no known outcome. The confirmation says that the data is erased, and the lead's number is gone. But the number is still in the claim, next to the organisation and the lead, until the first daily pass after the claim is a day old, so for up to two days.
*Fix:* for kept claims without a campaign, set `stepKey` to the row's own ID in the same step. It stays unique, and nothing reads the key of such a claim: `adoptVendorCall` and `markUnknown` use it only for campaign calls. Also use real keys in the check, see below.

## Do the tests prove what they say?

- **Billing is asked again, and one failure doesn't stop the others:** yes, also that a deletion that was called off is left alone.
- **Opt-out with an emptied claim:** yes, with the number read from Vapi.
- **Which claims stay:** the integration check has the right four cases, but uses the row's ID as the step key. That is why finding 1 doesn't show. Add an outreach and a demo claim with real keys, and look for the number in the whole row.
- **The whole chain:** each step has its own test, but none goes from a kept claim through the late event and the daily pass to the deletion at Vapi. The integration check could create the row as the event does and run the pass once more.

## Recheck of CAL-309 (edc5928)

- **1:** fixed. The rule now says that the wish not to be called comes first and that no call back is offered then. The tool also refuses for someone who is marked, makes no task and leads to no email. Tested.
- **2:** fixed. The AI is told to answer the question whether it is a person, instead of arranging a call back.
- **3:** the test call is in `docs/ops/DEPLOY_PROD.md`.

How the AI really behaves is still only shown by a call.

## Summary for the human

After a customer is deleted, cards saved late are now removed at Stripe, and calls that were still running are found and deleted at our calling provider. Nobody is called or charged because of it. One correction is needed: for some calls the phone number is still stored for up to two days in a place that was overlooked.

## After the review (main session)

- **1:** fixed: a kept claim without a campaign gets its own ID as step key. The integration check now has claims with a number in the key and looks for it in the whole row.
- Accepted: a call for which no event ever arrives stays at Vapi, as before.

Not rechecked by the reviewer.
