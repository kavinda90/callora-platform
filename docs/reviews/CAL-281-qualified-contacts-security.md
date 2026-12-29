# CAL-281, second part, security review: a qualified lead becomes a contact

**Verdict: PASS WITH NOTES.** It can be merged. There is no critical, high or medium finding. I found no way to read, link or change another customer's contact, and nothing new calls or emails anybody by itself.

Branch `cal-281-qualified-contacts`, commit 77d8cb5, reviewed 2026-12-29 against `origin/main`.
Checked by reading the code, running `qualifyGate.test.ts` (73 pass), and running it again in a temporary copy with single conditions removed and three extra cases. The races were run on the test database in memory or read, not run on Postgres. D-033 (item 4) is on the branch `cal-122-large-downloads`, not on this one.

## What was checked

| Question | Result |
|---|---|
| Another customer's data | Safe. All four contact and lead queries in `leadContact.ts` have the organisation, which comes from the lead's own row. The unique rule on numbers is per customer |
| Organisation being deleted | Safe. No contact is made once the mark is seen. One made just after it is erased by the passes: at once, after 15 minutes and daily for a month. They select contacts by what they still hold, not by date |
| Export | The contact is in it (`orgExport.ts:49`), and so is the lead with its link |
| Two verdicts at once | One contact: the second creation is refused by the unique rule and the first contact is linked. An existing link is never replaced |
| Contact deleted at that moment | The database refuses the link. The verdict stays, and the lead has no contact |
| Calls after an opt-out | Still refused. The check before a dial reads the lead and the do-not-call lists by number, never the contact |
| Emails | None starts. The new contact has no email address, joins no list, and no automation is started. The follow-up email in a call always refuses, and a booking invites nobody |
| Logs | Only the organisation's id, the lead's id and an error code of a fixed form |
| Off-limits files | None changed |

## Findings

**1. Low: a person who opts out at that moment still becomes a contact.** `services/lead-service/src/services/leadContact.ts:10-15`
The lead is read again, but not its `doNotCall` or `status`. If the opt-out is saved after the verdict and before the link, a contact is made; an extra test case showed it. No call results, because the dial check still refuses. But the customer sees a new contact without a sign of the opt-out. The email about a qualified lead does check this (`callCompletedWorker.ts:296`).
Fix: read both fields and stop if the person has opted out; add the same condition to the update that links.

**2. Low: the link switches on code that never had a linked lead before.** Nothing else in the services writes `Lead.contactId`. From a later call to the same lead:
- `ghlSync.ts:155`: if the contact is known at GoHighLevel, the summary, the start of the transcript and the lead's status go to it. This setting is on by default. It is the customer's own account, but a workflow there may react to the status. Production can't send calls there until CAL-199 is done.
- `callTools.ts:597`: an email address heard in the call is stored on the contact if it has none. The contact can belong to another business with the same number. Nothing is sent until the customer adds the contact to a list, and opt-outs from email still apply.
- `callTools.ts:352`: a booking also makes a deal.

All of it stays with the same customer. The plan names none of it.
Fix: add it to the plan, and test it with a linked lead before CAL-199 is deployed.

**3. Low: three conditions can be removed and all tests still pass.** `services/lead-service/src/__tests__/qualifyGate.test.ts:453`
- The organisation in the lead's read and in the update that links (`leadContact.ts:11` and `:41`). Neither can be misused today, because the route has checked the lead. The filter on the search for a contact is tested.
- `isOrgClosed` before a contact is made (`:27`). An extra case showed that it works.
- `contactId: null` in the update (`:41`), which keeps a link made meanwhile.

Fix: call `linkContact` directly with another organisation's id, and add a case for each of the other two with `db.after`.

**4. Low: a number stored with punctuation isn't recognised.** `leadContact.ts:20`
A contact stored as "(415) 555-0123" isn't found, so a second one is made; an extra case showed it. The contact form stores the plain form, but GoHighLevel's is stored as it arrives (`ghlSync.ts:85`). The plan says "however the number is stored".
Fix: correct the plan, or bring numbers from GoHighLevel into the plain form when they are stored.

**5. Low: a contact that the customer deleted comes back** if the same lead is called and qualifies again (`leadContact.ts:15`), because deleting a contact empties the link.
Fix: say so on the page that deletes a contact, or remember the deletion on the lead.

## Note

Sandbox calls also mark a lead `QUALIFIED` (`services/calling-service/src/services/vapi.ts:413`) and make no contact. That is right for made-up calls, but a customer who tries the sandbox will see a qualified lead without a contact. No other code sets a lead to `QUALIFIED`.

## Summary for the owner

When the AI judges a lead as qualified, the customer now gets a contact for it, or the lead is linked to the contact they already have. Customers stay separated, deleting an organisation also erases these contacts, and people who opted out still can't be called. The best small improvement is finding 1: don't make a contact for somebody who opts out at that very moment. Before calls are sent to GoHighLevel, also look at finding 2, because linked leads make that code run for the first time.

## After the review (main session)

Not rechecked by the reviewer.

- 1, 4: fixed. 2, 5: described in the plan. 3: tests added for an opt-out, a link and a deletion at that moment.
