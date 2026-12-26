# CAL-198 — security review

Branch `cal-198-duplicate-leads`, commit 4b6f530 vs d6e8db9 · Reviewer: security-reviewer · 2026-12-26
Plan: `docs/plans/CAL-198-duplicate-leads.md`

**Verdict:** PASS WITH NOTES

Both queries stay inside the caller's organisation, and nothing has to be fixed before the merge. No off-limits file, migration or dependency changed. *Run* means I ran it; everything else is by reading.

## New with this change

### Low
**1. The last two digits miss a saved number that doesn't end in them.** `services/lead-service/src/routes/internal.ts:237`.
`phoneKey()` reads these as +14155550101, but `endsWith: "01"` doesn't find them (*run*): `(415) 555-0101 ` with a space at the end, `+1 415 555 0101 ext 5`, `+1 415-555-010-1`, and a number followed by an invisible direction mark.
The import stores only digits, so its leads are always found. Outreach stores the number as it was passed on (`services/calling-service/src/routes/internal.ts:484`), and lead search stores Google's text.
*Failure:* outreach saved `(415) 555-0101 `. A search finds the business as `+1 415-555-0101`, adds it again, and a campaign can call it as well. Where the saved text is exactly Google's, the old comparison did find it, so for such a number this is a step back. I know of no case where Google writes a number that way.
Fix: also ask for the exact text: `OR: [{ phone: place.phone }, { phone: { endsWith: … } }]`. To close it fully, compare digits in SQL as `shared/src/blacklist.ts` does.

**2. A demo call now hides that business from lead search.** `services/lead-service/src/routes/internal.ts:236`.
The query includes leads of the `__DEMO__` campaign, which are never called by a campaign. The old query did too, but matched only if the demo number was typed exactly as Google writes it. Now any way of writing it matches.
*Failure:* a customer tries a demo call to `+15125550100`. Later searches skip that business, count it as "skipped", and it never becomes a real lead.
Fix: add `campaign: { name: { not: "__DEMO__" } }`, as outreach does (`services/calling-service/src/routes/internal.ts:459`), with a test.

**3. An extension is ignored in the comparison.** `shared/src/phone.ts:158`.
*Failure:* an old lead `+1 415 555 0101 ext 5` is in the campaign. It can't be called as written. Importing `+1 415 555 0101` is skipped, so nobody there is called. Neither the import nor the search saves such a lead today, so only older rows can cause this.
Fix: none needed. If wanted, ignore saved numbers that aren't `callable`, except those marked do-not-call.

## Older

### Medium
**4. An import that takes more than 5 seconds saves nothing.** `services/campaign-service/src/routes/campaigns.ts:189`, `:219`.
Each lead is its own insert in a transaction with Prisma's limit of 5 seconds. *Run* against a local Postgres: 4,300 rows took 1.2 s; 20,000 rows stopped at 5.0 s with a 500 and 0 leads saved. The production `edge` accepts 100 kB (`bundles/edge/src/index.ts:289`), about 4,300 very short rows, so today it mostly fits. A database 1 to 2 ms further away can push the largest imports over the limit.
This change makes it better: the old lookup took 7.8 ms per row with 100,000 leads, or about 33 seconds for 4,300 rows.
Fix, in a separate item: collect the new leads and save them with `createMany`. Nothing else needs the transaction to be long.

### Low
**5. Outreach still compares numbers as text.** `services/calling-service/src/routes/internal.ts:459`.
*Failure:* a business is a lead as `+1 512-555-0100`; outreach to `+15125550100` creates a second lead. A do-not-call mark on the first lead isn't seen on the second. An opt-out spoken in a call is also saved by number, so that one still holds.
Fix: compare with `phoneKey()` there too, in a separate item.

**6. A failed import answers with the database error's text.** `services/campaign-service/src/routes/campaigns.ts:246`.
*Run:* the 5-second failure returned Prisma's message to the customer, including a piece of our source code. I saw no phone number in it.
Fix: a fixed text and code, and only the error's name in the log.

## Checked and fine

- **Tenant isolation.** Search: the query is scoped by the `organizationId` in the internal request, which campaign-service takes from the session. Lead-service itself has no login on `/internal` (`services/lead-service/src/app.ts:35`): older, already CAL-082, and not made worse here. Import: from the verified session, the campaign is checked first, and the new query adds the organisation, which the old one lacked. Another organisation's campaign answers 404 (*run*).
- **Wrong matches.** Apart from the extension (3), two texts are equal only if they are the same full number. `+44 (0)20 …` equals `+44 20 …`, which is right. A number that can't be read equals only the same text, so it can't hide a real lead.
- **Soft-deleted leads** are ignored, as before: a deleted lead can be imported again (*run*).
- **Leads marked do-not-call** still count as existing. The change is stricter: such a business no longer comes back as a new lead without the mark because its number is written differently.
- **100,000 leads** (*run*, real route and Prisma client, Node limited to 200 MB). Import of 2 rows: 0.2 s, other requests wait at most about 75 ms. 9.2 MB with 400,000 rows, all known: 0.4 s, 126 MB heap, others wait about 0.3 s. Search with 20 results: 0.24 s in total, about 1,000 numbers read per result.
- **Logs and answers.** No new log line, and no phone number is added to an answer.
- **Tests** (*run*: 11, 35 and 85 pass). I broke a copy in six ways: no organisation in either query, no campaign in the import, no check within the file, three digits instead of two, and comparing text. The tests caught all six. Not covered: 1, 2, soft-deleted leads.

The measurements used a temporary database, since removed. Its schema lacked two migrations that don't touch leads, because the `vector` extension isn't installed here.

## Summary

The same business is no longer added twice because its number is written differently, in a lead search or in an import, and one customer's leads can't affect another's. Large campaigns are handled well, and imports are much faster than before. I would fix 1 and 2 soon, since both are one line: a few unusual ways of writing a number are still missed, and a demo call now keeps that business out of later searches. The import's 5-second limit (4) is older and deserves its own item before go-live.

## After the review (main session)

- **1** the old exact comparison is back beside the last two digits. **2** demo leads don't count. **4** `createMany`.
  **6** a fixed text. **3** needs nothing. **5** is in CAL-199, with the other work on outreach calls.
