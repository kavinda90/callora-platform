# CAL-249 security review: isolation check for lead-service

**Verdict: PASS WITH NOTES**

Branch `cal-249-lead-isolation`, commit f927f5e, reviewed 2026-12-27 against `cal-249-campaign-isolation`. No route of lead-service was
found that shows or changes another customer's rows, apart from the bare id in finding 3. Findings 1 and 2 are one added line each and
worth doing in this PR.
*Run* = tried in a throwaway copy with a private Postgres 17. *Read* = by reading only.

## The findings on the campaign branch

**1 to 5 are fixed.** *Run:* every mistake that passed before and was meant to be covered now fails: a tried call to calling-service, an
address that can't be read, a `Request` object, another GoHighLevel token, changed call logs, deleted coaching insights, the digests of
a member, the organisation in the body (new campaign, settings), blocked numbers at Start, and a change to B in the last-admin case.
Still open from finding 4, as agreed there: digest numbers, the checklist's user count, and calls with an unknown result.

## Findings

### 1. Low: a second page without the organisation goes unnoticed
`tests/integration/lead-isolation.check.mjs:27-30`

The page cursors are only B's. For those the look-up of the cursor already gives an empty page, so the query for the page itself is
never tested. With the organisation taken out of it, A's second page holds B's rows and the check passes. *Run.* The real code is right.
*Fix:* also ask as A with A's own newest row as the cursor. *Run:* that fails with the mistake and passes without it.
The same lines say that the page is empty for A, but don't check it: with the cursor looked up among everyone's rows the check still
passes. *Run.* Little would show: whether a row exists, and roughly when it was made.

### 2. Low: the organisation in the body of a new buying signal isn't tested
`tests/integration/lead-isolation.check.mjs:32`

The request names B's lead, so it ends with 404 before the body matters. A route that stored the signal under the organisation from
the body passed. *Run.* Today unknown fields are dropped before the route sees them (*Read*).
*Fix:* the same request with A's own lead, 201 expected. *Run:* it catches the mistake.

### 3. Low: the id of the other customer's campaign is still in the answers
`services/lead-service/src/routes/leads.ts:10-12`, `leadIntel.ts` (enrich), `publicV1.ts` (leads)

The campaign's name, prompt and settings are hidden, but `campaignId` still holds the id. The id opens nothing: every campaign route
checked in the CAL-249 campaign review needs the organisation as well. The follow-ups page groups by this id. *Read.*
*Fix:* none needed now. The clean-up of old links in CAL-120 removes it.

### 4. Low: smaller mistakes the check would miss
*Run*, each passed. The real code is right (*Read*).
- The blacklist's maximum counted over all customers.
- A revoked API key that still works. That is no question of isolation, but no test in lead-service has a revoked key either.

### 5. Low: with an existing plan the check depends on that plan
`tests/integration/lead-isolation.check.mjs:51`

It takes the first plan it finds. If that one allows no API calls, the check fails with 429, though nothing is wrong. *Run.* It can't pass
wrongly because of it, and CI starts without a plan. *Fix:* give the customers a plan of known limits, or say so in the comment.

### 6. Info: another campaign's name is used in the lead search
`services/lead-service/src/routes/internal.ts` (scrape, the check for known numbers)

Whether a lead comes from a demo is read from its campaign's name, also through an old link. At worst a customer gets a lead twice.
Nothing is shown. *Read.*

### 7. Info: two hidden campaigns share an empty key
`frontend/src/app/(dashboard)/follow-ups/page.tsx:123`

With more than one hidden campaign, React warns about the key. The groups stay separate. *Read.* *Fix:* use the leads' `campaignId`.

## The questions

- **Do the cases prove what they say?** Yes, apart from 1 and 2. *Run*, each fails when the organisation is taken out of: one lead's intel,
  enrich, signals and follow-up, deleting from the blacklist, the calls behind the best time, and each of the three API lists; also when
  the blacklist takes it from the body, when an API key's organisation comes from the query, when any key opens the first customer, and
  when any of the three answers shows the hidden campaign.
- **Vendors:** none is reached. There is no Gemini key and no website in the notes, and only the spending check has a stand-in. *Read*, and the
  check fails for any other address.
- **Clean-up:** the plan and the subscriptions are gone after a pass and after a crash right behind them. A plan that was there before
  stays unchanged. One `KeyAccessLog` row stays, from looking for the Gemini key; it names no customer. *Run*, all tables counted.
- **The product change:** right. Both organisations come from the database, the list, the single lead and the follow-up are covered, and
  the customer's own campaign is still shown. *Run.* The page no longer links to an empty address. *Read.*
- **The two internal routes:** both read the lead, its calls and the campaign with the organisation given, and a search can't add leads to
  another customer's campaign. Only finding 6 follows an old link. *Read.*
- **For the next services:** the helper compares rows only in tables with an `organizationId`, plus call logs and coaching insights.
  Calling and notification have more tables without one (list members, sequence steps, number checks). Add them to `CHILDREN`. *Read.*

## Tests run

All three checks passed on the branch (CRM 56 requests, campaign 35, lead 17). Unit tests and the frontend were not run.

## Summary for Kavinda

One customer can't see or change another's leads, buying signals or blacklist through lead-service, signed in or with an API key, and a
campaign that an old wrong link names is now hidden. The gaps from the last review are closed. The new check is good, but it doesn't
notice a mistake on the second page of the API lists or a customer named in the body of a buying signal; one extra line each fixes that.
Nothing blocks the merge.

## After the review (main session)

Not rechecked by the reviewer.

- The second page of the API lists is tested with the caller's own cursor, a new buying signal with another organisation in its body, and a revoked API key.
- The follow-ups page uses the leads' `campaignId` as its key.
- Left as they are: a blacklist maximum counted over all customers, the bare `campaignId` in answers, and the check's use of the first plan it finds.
