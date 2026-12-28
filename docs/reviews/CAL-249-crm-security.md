# CAL-249 security review: the open crm-service cases (#158)

**Verdict: PASS WITH NOTES**

Branch `cal-249-crm-rest`, commit 9f1dbed, reviewed 2026-12-27 against 720a16d (#157). Tests and backlog only, no product code.
*Run* = tried in a throwaway copy with a private Postgres 17. *Read* = by reading only.

No leak found in crm-service. Findings 2, 3 and 6 of the CAL-002 review are closed, except for the look-up by phone in finding 1. Nothing here holds the merge.

## Findings

### 1. Medium: a missing filter in the import by phone number isn't noticed
`tests/integration/tenant-isolation.check.mjs`, case "GoHighLevel's contacts, deals and replies"; product line `services/crm-service/src/services/ghlSync.ts:109` (*Run*)

With the organisation taken out of this look-up, the check passed in all five runs, also on a fresh database. Both customers have a contact with this number. The database finds
contacts by number in an index that is sorted by number and then by organisation, and A's id comes before B's. So A finds its own contact, although B's row was stored first. With
the mistake, an import by one customer could overwrite the other's contact. *Fix:* also import a number that only B knows (`+14155554003` is there) and wait for A's new contact. With
that, the unbroken build passes and the mistake is caught.

### 2. Low: the unnoticed deal filter does matter, for old wrong links
`services/crm-service/src/services/ghlSync.ts:374` (*Run*)

The contact is the caller's own, but its deals need not be: an old deal of B's can point at A's contact (CAL-120). Without the filter, an event for A then changes B's deal. The
code is right. *Fix:* before the events, give B a deal that points at A's contact with the id `shared-second`. With that, the unbroken build passes and the mistake is caught.

### 3. Info: `assertUntouched("", "").catch(() => {})`
`tests/integration/tenant-isolation.check.mjs`, twice in the same case (*Run*)

It can take a wrong change as the new start, but only one that comes late. The first call follows only the seeding of the case, and the last one follows a comparison that has already passed.
A deliberate wrong write to B's contact 400 ms after a reply went unnoticed, because the comparison waits 40 ms. A late write by an earlier case was caught. Crm-service has no such delay today.
*Fix (optional):* none needed; a separate function that only takes the new start would say more clearly what is meant.

## The questions

- **CAL-002 finding 2, export and import:** closed. Missing filters for calls, email log, contact attempts, blocked numbers, users and the subscription are all caught (*Run*). The case
  that asks for something of B's in every part is a good guard for new parts. The import matches by id are caught; by phone, see finding 1.
- **CAL-002 finding 3, filters, pages, own rows:** closed. The new cases name B in lists, delivery pages and changes of own rows (*Read*).
- **CAL-002 finding 6, webhook and internal routes:** closed. A known deal, a deal's contact, and a reply by email or by number are each caught without their filter (*Run*).
- **The connect link:** taking the organisation from the query is caught (*Run*).
- **The backlog text** matches what the checks do. The open points it names are right (*Read*).
- **Cleaning up:** a crash while customer A is stored leaves no customer rows and no extra plan. Only `KeyAccessLog` rows stay, without customer data (*Run*).

## Tests run

The check passes unchanged: 66 requests on 45 routes. 17 mistakes: 14 caught, 3 not (findings 1 to 3). CI is green. I ran nothing at the same time on the same database.

## Summary for Kavinda

The test for contacts, deals and GoHighLevel now also covers the export, the import and the events from GoHighLevel. I found no way for one customer to reach another's data. The pull
request can be merged. One gap should be closed soon: a mistake in how imported contacts are matched by phone number would not be noticed today.

## After the review (main session)

Not rechecked by the reviewer.

- **1:** fixed. The case also imports a number that only B knows. It fails without the filter.
- **2:** fixed. B has a deal that points at A's contact. The case fails without the filter.
- **3:** left as it is.
