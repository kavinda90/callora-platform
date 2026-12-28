# CAL-249 security review: auth-service and analytics-service (#156)

**Verdict: PASS WITH NOTES**

Branch `cal-249-auth-analytics-isolation`, commit d3198de, reviewed 2026-12-27 against `origin/main`.
*Run* = tried in a throwaway copy with a private Postgres 17. *Read* = by reading only.

No leak found in either service. Both product changes are right. Nothing here has to be fixed before the merge.

## Findings

### 1. Low: a key's hash in the audit log would go unnoticed
`services/auth-service/src/routes/developerKeys.ts`, `writeAudit` (*Run*)

The audit row of an API key is now shown to every member of the customer. Today it holds only the name and the scopes. With the key's hash and the key itself
added to its metadata, the isolation check still passed; with the hash added, so did the unit tests. *Fix:* in the case "a customer's audit log shows its new API keys", compare the
metadata exactly.

### 2. Low: API key rows from before the change stay hidden
`services/auth-service/src/routes/developerKeys.ts` (*Read*)

The log is found by `targetOrganizationId`, which old rows lack. Nothing leaks; the customer's history is only incomplete. *Fix:* none needed before go-live, or fill
them in once with a migration.

### 3. Info: the other column in the audit log
`services/auth-service/src/routes/auditLog.ts` (*Run*)

Reading the log by `organizationId` instead of `targetOrganizationId` passes this check. A root test (`list-pages.test.ts`) fails with it, so it is covered.

## The questions

- **Analytics filter:** right and complete. Every query in `analytics.ts` and `stats.ts` names the organisation, directly or through the lead (*Read*). Taking out the new filter,
  the one of the call volume or the one of the latest calls fails the check (*Run*).
- **What the audit row shows:** the action, the user's id, the key's id, its name and its scopes. Not the key, its hash or its first characters. Every member already sees
  names and scopes in the list of keys. (*Read*)
- **Can the check pass with a leak?** Not in the ways tried, apart from finding 1. Reading everybody's log, a key row without its organisation, a number set up for
  another customer, and a change of B's reset tokens all fail it (*Run*). `unmarked` is limited to answers with only numbers, and those numbers are compared for A.
- **What it can't see:** register, login, email verification and password reset, which have no session. Their tokens are stored as hashes, expire and work once
  (*Read*). Unit tests fail when a reset link can be used twice, or cancels another user's links (*Run*). The `ELSEWHERE` list could name those tests.
- **Cleaning up:** a crash while customer A is stored leaves no rows behind, in both checks (*Run*).

## Fixes from the review of #155

All right, all *Run*: a checkout page for another organisation, and a list of open pages without a customer, fail the new case. A request the stand-in doesn't know
fails the check even if the product swallows the error. The unit tests notice a refused card that is used and a plan-change key without the subscription. With the
internal token check switched off, the check now fails with the name of the case and cleans up. Finding 5 of that review stays open under CAL-082.

## Tests run

Auth (15 requests on 12 routes), analytics (3 on 3), billing (13 on 12) and calling (63 on 46) pass unchanged. 284 auth unit tests pass. CI is green.

## Summary for Kavinda

One customer can't see another's figures, API keys or audit log. The pull request also corrects two small things: a campaign's figures no longer count a lead of another
customer, and a customer now sees its own API key changes in its audit log. It can be merged. One small test could be made stricter later.

## After the review (main session)

Not rechecked by the reviewer.

- **1:** fixed. The check compares the metadata of a new key's audit row exactly.
- **2:** left. Callora isn't live, so there is no history to complete.
- **3:** nothing to do.
