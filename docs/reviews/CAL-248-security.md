# CAL-248 security review: the other edits accept a save without a change

**Verdict: PASS**

Branch `cal-248-empty-edits`, commit ede0773, reviewed 2026-12-27 against `origin/cal-120-empty-edit`. Findings 1 and 2 of
`docs/reviews/CAL-120-security.md` are closed. Nothing needs to change before the merge.
*Run* = tried in a throwaway copy, with a private Postgres 17 where named. *Read* = by reading only.

## Findings

### 1. Info: no test tries another organisation's cold sequence settings
`services/notification-service/src/routes/coldEmailSequences.ts:129-152`

The tests stay green if the organisation is taken out of the look-up, or out of the write (*Run*, one at a time). Each covers for the other,
so nothing is open today. *Fix:* edit another organisation's sequence in `stepEdit.test.ts` and expect 404 and an unchanged row.

### 2. Info: the 409 can name the wrong reason
Same route. If the sequence is deleted, not started, between the look-up and the write, the answer is "Cannot edit a RUNNING
sequence". Nothing is changed. *Read.* Not worth more code.

## The questions

- **All nine edits and the sequence's settings:** done. *Run:* each has a test that fails when its line is removed. Postgres accepts the
  new write for each of the tables.
- **Local numbers:** writing the organisation again can't move a number. The value and the filter are the same one, from the session, and it
  comes after the request's fields. *Run* on Postgres: 1 row for the own number, 0 for another organisation's, and both still belong to
  whom they did.
- **Fields a request can set:** the same as before. Every route keeps only the fields of its list, and the date or organisation comes last.
  *Run* on all routes but the webhook's, with an organisation, a date and other internal fields in the request: none was saved. The webhook
  route names its three fields one by one (*Read*).
- **A sequence that starts meanwhile:** 409, nothing saved, no line in the audit log. *Run*, also the write itself on Postgres.
- **The changed response:** still the whole sequence with the same fields, now read again within the organisation. It can hold a change
  made just after this one, and is empty only if the sequence disappears in between. *Read.*

## Tests run

calling-service 1200, crm-service 304 and notification-service 2693 passed. Root and frontend tests were not run: the change doesn't touch them.

## Summary for Kavinda

The remaining forms can now be saved without a change, and a cold email sequence that has just started can't be
changed any more. Nobody can reach another customer's data through this. Safe to merge, after CAL-120.

## After the review (main session)

1: the test is added. 2 stays as it is.
