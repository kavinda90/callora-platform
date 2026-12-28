# CAL-249 security review: isolation check for campaign-service

**Verdict: PASS WITH NOTES**

Branch `cal-249-campaign-isolation`, commit 468ab4a, reviewed 2026-12-27 against `cal-120-old-links`. No open leak between customers
was found in campaign-service's routes. The product change is right. The notes are gaps in what the checks notice; 1 to 4 are small
and best fixed in this PR, because the next services will copy this code.
*Run* = tried in a throwaway copy with a private Postgres 17. *Read* = by reading only.

## Findings

### 1. Medium: an attempt to start a call goes unnoticed
`tests/integration/campaign-isolation.check.mjs:155`, `tests/integration/_isolation.mjs:125`

`CALLING_SERVICE_URL` isn't set, so a request to calling-service has no valid address. The stand-in for `fetch` fails while reading
the address, before it records anything. No call can go out, but a route that wrongly tries one still passes. The same happens if
`fetch` gets a `Request` object. *Run*, both.
*Fix:* set `CALLING_SERVICE_URL` to a `.test` host (*Run:* the attempt then fails the check, and the unchanged code still passes),
and record an address that can't be read as unexpected.

### 2. Low: the CRM check lost one strictness
`tests/integration/_isolation.mjs:286`

Before, GoHighLevel's stand-in had to see B's own token. Now anything that names B is enough, and B's location does. With a client
that sends another token, the old check fails and the new one passes. *Run*, both versions.
*Fix:* let a check give the text to look for (`<mark>-token` for crm-service).

### 3. Low: changes to B's call logs and coaching insights aren't seen
`tests/integration/_isolation.mjs:156-170`

Rows are compared only in tables with an `organizationId`. `CallLog` and `CoachingInsight` have none. A route changed to alter B's
calls or delete B's insights passed. *Run*, both. No route does this today (*Read*). The old CRM check had the same gap.
*Fix:* also compare the tables that belong to a customer through a lead or a digest.

### 4. Low: mistakes in campaign-service that the check would miss
*Run*, one at a time; each passed. The real code is right in all of them (*Read*).
- `coaching.ts:26-28`: the list of digests for a user who isn't an admin, without the organisation. Every request is made as an
  admin. This is the most important one: it would show other customers' digests.
- `campaigns.ts` (new campaign) and `settings.ts` (change settings): the organisation taken from the body. The query and the headers
  are covered, the body only in the CRM check.
- `campaigns.ts` (Start): B's blocked numbers applied to A. The case exists for follow-ups only.
- `coachingAnalyzer.ts:55-61`: a digest's numbers without the organisation. The week used has no calls.
- `onboarding.ts:39`: the number of users in the checklist. Both customers have two, so the answer is the same.
- `campaigns.ts` (one campaign): the calls with an unknown result, without the organisation. Little could show, as the campaign is A's.

*Fix:* add a request as a member, the body cases of the CRM check, and one blocked number for Start. The rest can go to the backlog.

### 5. Low: a change to B in a case without `assertUntouched` is absorbed
`tests/integration/_isolation.mjs:246`, `tests/integration/campaign-isolation.check.mjs:141-145`

After `cases`, B's rows are read again without a comparison. The last-admin case doesn't compare either, so a change to B's users in
that request passed. *Run.* *Fix:* call `assertUntouched` in that case, or compare before line 246.
In the requests themselves nothing is absorbed: the difference is taken before `before` is replaced, and a change made 300 ms after
an answer failed a later case. *Run.*

### 6. Low: two other places in campaign-service follow such a link
*Read.* Neither is new, and neither starts a call or shows A a lead of B's.
- `workers/callCompletedWorker.ts:248,313`: after a call to B's lead, the email to B's own admin names A's campaign and links to it.
  The progress message goes to A's campaign channel, which nothing in the repo reads. *Fix:* use the campaign only if it belongs to the
  lead's organisation.
- `workers/sweep.ts:132`: a due lead of B's selects A's campaign. The leads are then read with the organisation, so no run starts
  because of it. If A is blocked, A's finished campaign is marked as paused. *Fix:* compare the lead's organisation too.

### 7. Info: rows left behind
*Run*, all tables counted before and after. The campaign check leaves nothing of its own, also when the seed or the preparation breaks
off; call logs and the template are gone. On an empty database, 57 general calling-window rows stay, which the service adds itself
when it starts. The CRM check leaves one `KeyAccessLog` row, as it did before. After the time limit nothing is removed, as the file says.

## The questions

- **Can the helper pass although something is wrong?** Only as in 1, 3 and 5. *Run*, each fails: a missing build of the service or of
  shared, no database address, another host, a host in the query, a database that is down, a new route without a case, a route without
  sign-in, a request to an unknown vendor whose error is swallowed, and one that doesn't use `fetch`.
- **Did the CRM check lose a case?** No: all 61 lines of requests are the same, and so are the further cases. It gained the other
  organisation's name in every request. One strictness is lost (2). The lower minimum of routes and rows costs nothing, as a listed
  route that doesn't exist still fails.
- **Do the cases prove what they say?** Yes. *Run*, each fails when the organisation is taken out of: the lead count, the campaign's leads,
  the import's known numbers, the leads for Start, the leads and blocked numbers for follow-ups, the last-admin count, the digest by id and
  the costs per day; also when the list takes it from the query.
- **Calls, emails, vendors:** none. Outside connections are stopped, and there is no Redis. 409 for Start is given before anything is
  queued. *Run* and *Read*.
- **The product change:** right. Both filters use the organisation from the session, and the check fails without either. *Run.*
- **CI:** the new step runs after the build and before the check that empties the tables. Its limit is longer than the check's own. *Read.*

## Tests run

Both checks passed on the branch (campaign: 35 requests on 31 routes; CRM: 56 on 45). The unit tests were not run.

## Summary for Kavinda

One customer can't see or change another's campaigns, coaching or settings through campaign-service, and the campaign list and page
no longer count or show another customer's lead that an old wrong link put there. The new check proves most of this on a real database
and cleans up after itself. It has a few blind spots: it doesn't notice an attempted call, and it never asks as a user who isn't an admin.
Nothing is leaking today, so the merge is not blocked, but findings 1 to 4 are worth fixing before the next service copies this code.

## After the review (main session)

Not rechecked by the reviewer.

- 1: every service address is a `.test` host now, and an address that can't be read or a `Request` counts as unexpected. A tried call to calling-service fails the check.
- 2: the CRM check asks for B's own token again.
- 3: call logs and coaching insights are compared too.
- 4: cases for a member's digest list, for the organisation in the body and for B's blocked numbers at Start. The other three are left out: numbers that say little, or second checks.
- 5: the last-admin case checks B's rows, and the helper says so for the next cases.
- 6: added to CAL-120. 7: left as it is.
