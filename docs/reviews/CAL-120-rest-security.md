# CAL-120 security review: the rest of the old wrong links (#159)

**Verdict: PASS WITH NOTES**

Branch `cal-120-rest`, commit ff9ab80, reviewed 2026-12-27 against `origin/main`.
*Run* = tried in a throwaway copy, the SQL on a private Postgres 17. *Read* = by reading only.

The six changes are right and break nothing for correct links. One place of the same kind is left (finding 1). It is a small change and best made in this branch.

## Findings

### 1. Medium: a weekly coaching email can go to another customer's user
`services/campaign-service/src/workers/coachingDigestWorker.ts:59-64` and `:157-164` (*Run*)

The worker makes a digest for every user that a customer's leads are assigned to, and looks up the address by the user's id alone. With a lead of A assigned to a user of B, B's
user got the email with A's call figures and coaching notes. This needs an old wrong link: no service sets a lead's user today (*Read*), and `Lead.assignedToId` and
`CoachingDigest.userId` are both in the new SQL file. The header of that file says that the app doesn't use such a link, which isn't true here. *Fix:* join `User` with the
same organisation in the raw query, look the user up with `organizationId: digest.organizationId`, and add a test.

### 2. Low: some links are missing from the SQL
`scripts/find-wrong-links.sql` (*Read*)

Not counted: `EmailRecipientListMember.contactId`, `EmailSend.contactId`, `EmailAutomationRun.contactId`, `Contact.ownerId`, `Deal.ownerId`, `CalendarBooking.taskId` and `dealId`, `CallScorecard.userId`,
`CallLog.campaignId`, `ContactAttempt.leadId` and `campaignId`. I found no place in the four services that shows or sends another customer's data through them. The last three copy the lead's link, so they can be wrong wherever
the lead's is. *Fix:* add them, or say in the header what is left out.

### 3. Info: ids of another customer still show
`services/lead-service/src/routes/leads.ts`, `publicV1.ts:59,79` (*Read*)

A wrongly linked lead still shows the bare id of the other customer's campaign or contact. The id opens nothing. *Fix:* none needed; it goes away when the rows are corrected.

## The questions

- **Is any place left?** Finding 1. Otherwise I found none in calling, campaign, lead or notification (*Read*). The contact's email address that `callTools.ts` loads for a call is never
  used. Asking for the email during a call writes only to an own contact. Calls are claimed only for the organisation's own campaign.
- **Demo leads:** unchanged. Their campaign belongs to the same organisation, so they still count as a demo, without an email (*Run*, existing tests).
- **System campaigns:** unchanged. The sweep leaves them out before the new check (*Read*).
- **Deleted campaign:** unchanged. The new comparison looks only at the owner, so a deleted own campaign is still named (*Read*).
- **Lead without a campaign:** better than before. The email links to the list of campaigns instead of to an address that doesn't exist (*Read*).
- **The sweep:** a blocked customer's finished campaign is still paused when it has a due lead of its own (*Run*, existing tests).
- **Deals:** a contact's deals are read for the caller only. For correct links the result is the same (*Read*).
- **The SQL:** it only reads, and prints only names of links and counts. It runs without an error on the current schema, and counted two wrong links that I had made, and not a
  correct one (*Run*).

## Tests run

- All 1202 calling and 575 campaign tests pass.
- Each of the six changes taken back, one at a time: all six are noticed by a test.
- `tests/contact-deals.test.ts` only recognises the word `organizationId` after `where`. It is a guard against forgetting it, not proof that it is the right one.

## Summary for Kavinda

Before an earlier fix, a record could be linked to another customer's record by mistake. This change makes sure that such old links no longer lead to wrong bookings, emails or paused campaigns.
It is right as far as it goes. One place is left: the weekly coaching email could go to a user of another customer. That needs an old wrong link, and nothing creates one today, but it should be fixed with this
change. The new script counts such links before going live.

## After the review (main session)

Not rechecked by the reviewer.

- **1:** fixed. The list of users and the look-up of the address both ask for the same organisation. The new test fails without either.
- **2:** fixed. The eleven links are counted too, 31 in all, and the header no longer says that no such link is used.
- **3:** left. The id opens nothing.
