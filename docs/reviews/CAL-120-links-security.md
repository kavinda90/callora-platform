# CAL-120 security review: old links to another customer's contact, user or lead

**Verdict: PASS WITH NOTES** (second look at commit 0f2dcd0, at the end; the first look at d07a550 was FAIL, for findings 1 and 2)

Branch `cal-120-old-links`, last commit only (d07a550), reviewed 2026-12-27. It fixes finding 4 of `CAL-002-security.md`.
The deal and task routes, and the GoHighLevel sync of deals, notes, call summaries and custom fields, no longer follow a wrong link. But the
commit switches off one sync for every customer, and bookings still follow a wrong link.

*Run* = tried on a private Postgres 17 with a stand-in for GoHighLevel, in a throwaway copy. *Read* = by reading only.

## Findings

### 1. Medium, new in this commit: custom fields are no longer synced after a call
`services/crm-service/src/services/ghlSync.ts:164` and `:227-228` (*Run*)

The commit takes `id` out of the selected contact, but line 227 still needs `call.lead.contact.id`. It is now always undefined, so the
custom-field sync after each call never starts, for customers with correct links too. Nothing is logged. The type check and all tests pass.
With `id` selected again, the same call does send the fields.
*Fix:* select `id: true` too, and add a test that a call summary is followed by the custom fields.

### 2. Medium, existing code that this commit should cover: a booking still follows a wrong link
`ghlSync.ts:255` (*Run*)

`pushBooking` looks the contact up by id alone. With an old wrong link, the other organisation's GoHighLevel contact id was sent to the
caller's GoHighLevel and stored in the caller's sync events, which the customer can read. No name, number or address goes with it.
New bookings copy the link from the lead (finding 5), so an old lead is enough. The commit says such a link is "never shown or sent".
*Fix:* select `organizationId` and use `ownGhlId`, as in the other four.

### 3. Low: the new case doesn't cover everything that was changed
`tests/integration/tenant-isolation.check.mjs:382` (*Run*)

Each new filter was taken out in turn: 7 of 9 were caught. Not caught: the call summary, and a note's own `contactId` (only the note's lead is tried).
Bookings have no case either.
*Fix:* add the three. The two internal routes can be called as they are.

### 4. Low: a hidden contact leaves an empty link on the deal page
`frontend/src/app/(dashboard)/pipeline/[id]/page.tsx:64` (*Read*)

`deal.contact` can now be null. Nothing crashes, but the page keeps a link without text to `/contacts/undefined`.
*Fix:* show a dash without a link.

### 5. Other services, briefly (*Read*, not a full audit; existing code, for the CAL-120 backlog line)

- **Medium:** `campaign-service/src/routes/campaigns.ts:143` shows every lead of a campaign, with its call transcripts, without filtering the leads by
  organisation. A lead stored with a wrong `campaignId` would be shown in full. `analytics-service/src/routes/analytics.ts:54` counts such leads. Do this one first.
- **Low:** `calling-service/src/services/callTools.ts:335-369` copies the lead's `contactId` into a new task, deal and booking without a check, so an old wrong link makes new ones.
- **Low:** `promptShadow.ts:68` and `transcriptRag.ts:85` (calling) and `coachingAnalyzer.ts:68,136` (campaign) read the stage of the contact's newest deal without an
  organisation. Only the stage is used, to sort calls into won and lost.

## The questions

- **Rest of crm-service:** only bookings are left. The contact page filters its linked rows. Notes show only their author, who always comes from the login. The export and the deletion
  select by organisation and follow no such link; calls go through the customer's own lead. Webhook deliveries send a stored payload to their own webhook.
  Answers and the export still hold the bare id of a wrongly linked row, which opens nothing. *Read.*
- **`ownLinks`:** doesn't leak or crash. A missing link and another organisation's both give null; if `organizationId` isn't selected, the row is hidden, not shown. Own links stay
  (*Run*). It removes `organizationId` from the linked contact; nothing in the frontend uses it, and the public API docs don't describe these routes (*Read*).
- **`ownGhlId`:** correct, also for a missing contact or lead (*Run* for calls). A note with a wrong contact falls back to the contact of its lead, if that is the customer's own (*Read*).
- **The new case:** it proves what it says for deals, tasks, a note through its lead, and custom fields. It checks that own data is still sent, so an empty result can't pass. It
  removes its rows, also after a failure: over the whole check only the known `KeyAccessLog` row stays (every table counted). *Run.*
- **Tests:** 304 unit tests of crm-service, its type check and the unchanged real-database check pass. *Run.*
- **Off-limits files, secrets, personal data:** none touched, none added. *Read.*

## Summary for Kavinda

Old wrong links no longer show another customer's contact or colleague on deals and tasks. Two things should be fixed before the merge, each a line or two: the commit accidentally stops
the automatic update of GoHighLevel fields after every call, and bookings were forgotten. What a booking gives away is only an internal GoHighLevel id, no personal data. Outside this service, the campaign page
has the same weakness and could show more, if a lead was ever stored with a wrong campaign. Searching the database for such rows, already planned in CAL-120, will tell whether any exist.

## After the review (main session)

- 1: fixed, `id` is selected again. The check now asks for a call summary and requires the custom fields after it.
- 2: fixed, bookings use `ownGhlId` too.
- 3: cases added for the call summary and for bookings. A note's own `contactId` stays without one: a note is only sent right after it is created, and creating it refuses a wrong link.
- 4: the deal page shows "No contact".
- 5: the campaign page is fixed with CAL-249; the others are in CAL-120.

## Second look

Commit 0f2dcd0, 2026-12-27. Findings 1 to 4 are settled and nothing new was found. The text above describes d07a550.

- **1, custom fields after a call:** fixed. With `id` taken out again, the check fails and names the missing custom fields. *Run.*
- **2, bookings:** fixed. The customer's own booking is still sent, one with an old wrong link is not. *Run.*
- **3, the check:** the filters for calls, bookings, deals and a note's lead were taken out one at a time; each time the new case failed. It still cleans up: only the known
  `KeyAccessLog` row stays (every table counted). *Run.*
- **A note's own `contactId`:** no case needed. `pushNote` is only called right after a note is created, and creating it refuses another organisation's contact. No route, worker or
  internal call sends an older note, and editing one neither sends it nor changes its link. The filter is a second lock. *Read.* It needs a case if notes are ever sent again later.
- **4, the deal page:** shows "No contact" without a link (*Read*); the frontend type check passes (*Run*).
- **Lost in the same way:** no. Every field used after each narrowed select in `ghlSync.ts`, `deals.ts` and `tasks.ts` is selected. *Read.* The type check doesn't catch such a mistake
  here, as finding 1 showed, so the check has to.
- **Tests:** 304 unit tests, the type check and the real-database check of crm-service pass. *Run.*
- **5:** the open points are in the backlog. The campaign page is not fixed on this branch, so CAL-249 must be merged too before go-live.
