# CAL-002 security review: one customer can't read, change or link another's CRM data

**Verdict: PASS WITH NOTES**

Branch `cal-002-crm-isolation`, commit 9190c11, reviewed 2026-12-27 against `origin/main`. It adds a check and a CI step, no product code.
The check is sound where it looks, and a failure turns CI red. It looks at less than it says: finding 1 should be fixed, and the
sentence in the backlog corrected, before the merge. No finding opens anything to a customer; finding 4 is an old, known remainder.

*Run* = tried on a private Postgres 17, broken versions only in throwaway copies. *Read* = by reading only.

How it was tried (*Run*): in the built service, 69 organisation filters and ownership comparisons were taken out, one at a time, and the check
run each time. **44 were caught, 25 were not.** Twelve other mistakes were added too: 2 caught, 10 not. The unbroken version passes.

## Findings

### 1. Medium: seven missing filters pass only because customer A is stored first
`tests/integration/tenant-isolation.check.mjs:339-340` (*Run*)

Without its filter, a "find first" query usually returns the oldest row. That is A's own, so A's answer looks right. Customer B is then given A's
row, but B's answers are never searched for A's data, or A's row is already deleted by then. This hides a missing filter in `ghl.ts` (connection, its settings,
calendars, pipelines, custom fields), in the connection that every GoHighLevel sync uses, and in the organisation of the export.
*Fix:* create B before A. With only those two lines swapped the unbroken version passes and all seven are caught. Better still, also search B's answers for A's data.

### 2. Medium: eight more filters on listed routes are never put to the test
(*Run*)

- **Export** (`:106`): B has no calls, email log, contact attempts, blocked numbers, subscription or usage, so those six parts of A's export would be
  empty even without a filter. *Fix:* create one of each for both customers, and require B's export to contain each.
- **GoHighLevel import** (`:158-159`, `:239`): the stand-in always returns empty answers, so nothing is ever imported, and the two look-ups that match
  a contact by GoHighLevel id or by phone never run. The 200 proves nothing. *Fix:* let it return a contact with B's id and phone, and require that A gets
  a contact of its own and B's is unchanged.

### 3. Medium: query parameters, changes of own rows and pages are mostly untested
`:94-168`, `:388-404` (*Run*, each as a deliberate mistake that the check let through)

- Lists filtered by `stage` or `completed`; the page and the `cursor` of A's own webhook deliveries.
- An organisation named in the query or a header of a **read**. Only five creating routes are tried.
- An organisation, contact or lead named in a **change** of A's own row, which could move or link it to B.

The product handles all of these correctly today (*Read*). *Fix:* a case for each. The organisation can be added to every request of A's in `send`.

### 4. Low, existing product code: old wrong links are followed in the other direction
`services/crm-service/src/routes/deals.ts:21,38`, `services/crm-service/src/services/ghlSync.ts:629` (*Run*)

The check stores rows of B's that point at A's contact, but none of A's that point at B's. With such an old row, a deal shows the linked contact of the
other organisation, and the custom-field sync can use a lead of the other organisation. Contacts already filter their linked rows (CAL-103).
New wrong links are refused, so this needs a row from before CAL-103. *Fix:* add it to CAL-120, which looks for those rows: filter the linked rows
here too, then add both cases to the check. It is not a reason to hold this branch.

### 5. Low: some kinds of new route don't fail the check
`:181-200` (*Run*)

A new route in a router or on the app fails it, as intended. A handler added with `app.use("/path", handler)`, or a whole Express app mounted that way, is
skipped without a word. Nothing in crm-service does this today. *Fix:* fail on every top-level layer that is neither a route nor a router and is mounted
on a path, and on every mounted app.

### 6. Low: the backlog promises more than was checked
`docs/backlog.md`, CAL-002 under Done

"Checked by removing each organisation filter in turn" is not so: see above. Say which were tried, or fix 1 and 2 first. Also name what is left out on purpose:
the seven filters behind the GoHighLevel webhook and the two internal routes (`ELSEWHERE`). The tests named there cover the signature, not isolation
between customers, and the internal routes have none named. Give them a case here or a line in CAL-249. The other three are a branch that can't be reached with
this data and two second checks behind a first one that is tested.

### 7. Low: an unexpected vendor call can go unnoticed
`:236` (*Run*)

A call to any vendor but GoHighLevel is stopped, so nothing leaves the machine. But the stand-in stops it before the network guard can record it, so if the
product swallows the error, the check passes. *Fix:* record it and require an empty list at the end, as for `guard.take()`.

### 8. Low: after the first failure the rest is noise
`:372-377` (*Run*)

B's rows are always compared with the start, and the list of vendor calls is only emptied after a success. One leak therefore failed up to 50 cases. CI is rightly red, but
the names after the first mislead. *Fix:* empty the list and take the new state as the start in a `finally`.

### 9. Info: what stays behind, and two small gaps in the guard
- One `KeyAccessLog` row stays after each run (*Run*, by counting every table before and after). It holds no customer data. After a time-out nothing is cleaned up (*Read*).
  "It removes its rows" should say so.
- The local-database rule is only applied in the parent. Someone who sets the child's variable by hand skips it (*Run*, with an address that doesn't exist). *Fix:* call `assertLocalDatabase()` in both.

## The questions

- **Linked rows and rows in every table:** B's rows are compared in every table that has an organisation, and a new, changed or missing one fails. Tables without one
  (calls, for example) are not compared; crm-service only reads calls. *Read.*
- **A's refusals:** real. The same request succeeds as B, and removing the shared ownership check of linked ids is caught. *Run.*
- **Non-local database:** a missing or invalid address, another host, a list of hosts and a `host` parameter are all refused before anything is loaded. *Run.*
- **Leaving the machine:** the network guard is on in both processes, no real key is passed on, and no Redis is used. *Read*; the stop itself *Run*.
- **Cleaning up:** every delete names the two organisations of this run, whose ids are random. Every other table had the same number of rows before and after. *Run.*
- **Hiding a failure in CI:** no. The step has no `continue-on-error`, and a failed case, a failed clean-up, a crash or a time-out all end with status 1. With the
  database switched off it fails too. *Run*, the time-out *Read*. Connection errors are muted, but still counted.
- **Off-limits files, secrets, personal data:** none touched, none added. Numbers and addresses are made up. *Read.*

## Summary for Kavinda

This adds an automatic test that signs in as one customer and tries to reach another customer's contacts, notes, deals, tasks and webhooks on a real
database. It changes nothing in the product and can't touch the live system. It works, and it catches most mistakes of this kind. But when I removed the protections one by one,
25 of 69 went unnoticed. Seven of those are fixed by swapping two lines, which should happen before the merge together with correcting the backlog. The other gaps can
follow. I found no way for a customer to reach another customer's data today, except that a deal saved with a wrong link before an earlier fix would still
show that contact; the search for such rows is already planned (CAL-120).

## After the review (main session)

- 1: fixed as proposed, B is stored first. The unbroken build still passes.
- 6: the backlog text is corrected.
- 2, 3, 5, 7, 8: added to CAL-249. 4: added to CAL-120. 9: left as it is.
