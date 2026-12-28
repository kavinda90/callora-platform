# CAL-249 security review: notification-service (#157)

**Verdict: PASS WITH NOTES**

Branch `cal-249-notification-isolation`, commit 720a16d, reviewed 2026-12-27 against d3198de (#156). Tests and CI only, no product code.
*Run* = tried in a throwaway copy with a private Postgres 17. *Read* = by reading only.

No leak found. The product code is right in every finding below; what is missing is a test that would notice if it broke. None of them holds the merge.

## Findings

### 1. Medium: nothing notices when the operators' token is no longer compared
`services/notification-service/src/middleware/platformAdmin.ts` (*Run*)

The eight `/api/cold-email/admin` routes show and change the sending domains of all customers, and one shared token protects them. With the comparison switched off, so that
only the length counts, the isolation check, the 2698 unit tests and the root tests notice nothing. Leaving the whole protection out is noticed by `domainStatus.test.ts`, but not by this
check. *Fix:* a unit test in which no token, a wrong token of the same length and one of another length all get 401.

### 2. Medium: a reply could be linked to another customer's contact unnoticed
`services/notification-service/src/workers/coldReplyWorker.ts:51` (*Run*)

When a reply becomes a deal, the contact is looked up by its email address within the organisation. Without the organisation in that look-up, the deal of one customer would point at
the contact of another who knows the same person. It is the only guard, and no test fails without it. *Fix:* a unit test with the same address at two customers.

### 3. Low: the daily opens of a campaign
`services/notification-service/src/routes/emailMarketing.ts`, `GET /campaigns/:id/analytics` (*Run*)

Without the campaign in this raw query, a customer would see the opens of all customers added up. Neither the check nor the unit or root tests notice. Only numbers would show.
*Fix:* give B more opens than A in the seed, and compare A's own numbers.

### 4. Low: the stand-in for billing says yes to any organisation
`tests/integration/notification-isolation.check.mjs:187` (*Run*)

A test email that is paid from an organisation that is neither A nor B passes this check. Naming B would be noticed. `testSendAndAutomation.test.ts` does notice it, so this is
covered. *Fix (optional):* let the stand-in answer only for the two organisations.

### 5. Low: `ELSEWHERE` names no tests
`tests/integration/notification-isolation.check.mjs` (*Read*)

It says why a route isn't called, but not what covers it; finding 1 hides behind such a line. *Fix:* name `resendWebhook.test.ts`, `coldEmailInbound.test.ts`, `coldEmailSecrets.test.ts` and
`optOut.test.ts` there, as #155 does for billing.

## The questions

- **`unmarked: /$^/`** is strict, not loose: it excuses no route, so every answer to B must show B's data (*Read*).
- **New `CHILDREN` entries:** the right parents. Reading the tables at the same time changes nothing in the comparison (*Read*). `ColdEmailDomainReputation` is missing; no customer route writes it.
- **The misses you know:** I agree that second checks after a first filter don't matter. Of the switched-off routes, sending and resuming campaigns need real cases once they are switched on;
  the sending worker filters the lists twice, and with only one of the two gone nothing fails. `enqueueAutomationRun` does have a unit test that fails without its filter (*Run*). The one that
  matters is finding 3.
- **Signed links and webhooks:** unit tests fail when the signature of a tracking link, of the reply token, of an inbound email or of a delivery event is ignored (*Run*). For the unsubscribe link: *Read* only.
- **Shared rows:** an opt-out with no organisation counts for everyone on purpose. Tests fail when opt-outs of one customer count for all, or an opt-out link counts for everyone (*Run*).
- **Shared sender domains:** tests fail when a customer could send from another customer's domain, by choice or from the pool (*Run*).
- **Workers:** the organisation comes from the stored row (*Read*). Tests fail without it in automations, sequence sends, replies and stop-on-reply (*Run*).
- **Shared answers about addresses:** whether an address exists is stored once for all customers. It says nothing about who asked (*Read*).
- **Internal routes:** the caller names the organisation. That they depend on the bundle for their protection is known (CAL-082).
- **Cleaning up:** a crash while customer A is stored leaves no customer rows. A normal run leaves one `KeyAccessLog` and one `ColdEmailVerification` row, without customer data (*Run*).
  The latter is for a made-up address.

## Tests run

The check passes unchanged (106 requests on 64 routes), as do 2698 unit tests. 7 mistakes against the check: 1 caught, 6 not. Unit tests catch five
of those 6, the sixth is finding 3. CI is green.

## Summary for Kavinda

This check shows on a real database that one customer can't see or change another's email lists, campaigns, sequences or sending domains. I found no leak, so the pull
request can be merged. Two small tests should follow: one for the token that protects the operators' routes, and one for replies from a person whom two customers know.

## After the review (main session)

Not rechecked by the reviewer.

- **1, 2:** fixed with unit tests. A wrong operators' token of the right length gets 401 on four routes, which share the one check, and a reply's contact is looked up at its own organisation. Both fail with the mistake.
- **3:** fixed. The check compares a campaign's daily opens.
- **4:** left; a unit test covers it.
- **5:** fixed.
