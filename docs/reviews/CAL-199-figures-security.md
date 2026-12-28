# CAL-199 security review: phone number and spending limits on the settings page (#162)

**Verdict: PASS WITH NOTES**

Branch `cal-199-own-figures`, commit d5ebf63, reviewed 2026-12-27 against `origin/main`.
*Run* = tried in a throwaway copy with a private Postgres 17. *Read* = by reading only.

Both routes show a customer only its own figures. No security finding holds the merge. Finding 1 is a wrong sentence on the page, best corrected in this branch.

## Findings

### 1. Low: the card says that calls use a shared number, but by default they don't go out at all
`frontend/src/components/phone-number-card.tsx`, `services/calling-service/src/routes/callConfig.ts:332` (*Read*)

A customer without an own number reads "Your calls use a number that Callora customers share". That is only so when `NUMBER_PROVISIONING_MODE` is `pool`. The default is `vapi-managed`, and the production
compose file sets nothing else. A call without an own number is then refused (`vapi.ts:132-136`), unless a local number fits the lead's area code. The old text said much the same, but in production
it was all anyone saw, because the request always failed. For the same reason, "the number calls are made from" isn't always right: a local number goes first. *Fix:* say only what is known, for example
"You don't have your own number yet."

### 2. Info: nothing stops the helper from being imported into browser code
`frontend/src/lib/tenantApi.ts` (*Read*)

Only the two server actions import it today. It holds no secret, and leaving out "use server" is right: with it, anyone signed in could call the helper with any path. *Fix (optional):* a comment "Server only", as
`deadSession.ts` has, or the `server-only` package.

### 3. Info: the tests don't notice if answers are cached
`tests/own-figures-action.test.ts` (*Run*)

With `cache: "force-cache"` in place of `no-store`, all tests pass. The code is right. The login is part of the request, so this would show old figures rather than another customer's (*Read*). *Fix (optional):* also
compare `init.cache`.

## The questions

1. **Isolation, and what is returned:** right. Both routes take the organisation only from the checked login. The answers hold exactly `e164`, or the four amounts. The number's vendor id, area code, dates and our
   price for it, which the old internal route partly gave, are no longer sent. The amounts are the limits and the sum of fixed estimates that are reserved before each action, not what a call cost.
   The CAL-232 plan keeps them for customers on purpose (*Read*).
2. **Who can read them:** every member of a customer in good standing, as for `GET /credits`. That fits: they are figures of the customer's own account, and changing the limits stays with
   Callora's operators. A customer that is overdue, suspended, cancelled or being deleted gets 402 from both services, also its admin (*Read*; for the limits *Run*, in the unit tests).
3. **The removed internal routes:** nothing used them but the two server actions. No service, script, test or runbook names them any more (*Read*). While a deploy is under way, an old page and a new service can meet for
   a moment; the page then shows its "unavailable" text.
4. **`tenantApi.ts`:** safe. Session, time limit, ended session and errors work as in `billing-status.ts`, and both callers pass the redirect on (*Read*; *Run* for the redirect). The paths are
   fixed in the code. A refusal and an error both give "unavailable", and no longer "shared number".
5. **The tests:** they prove what they say. In the services, all of these fail the isolation cases: the organisation taken from the request, any customer's number, a number that is no longer active, the whole stored
   limit in the answer, and the route without a login. In the frontend, leaving out the check for an ended session, passing on the redirect, or the check of the status fails, and so does an internal
   address (*Run*). Since the frontend no longer needs the internal token, the test that forbids it there is a good addition.

## Tests run

- Isolation checks: billing (14 requests on 13 routes) and calling (64 on 47) pass. 7 mistakes: 6 caught. The seventh, reading the whole row of the number, changes nothing in the answer.
- `overduePay.test.ts` (274) and `own-figures-action.test.ts` (8) pass. 5 mistakes in the frontend: 4 caught, 1 not (finding 3).

## Summary for Kavinda

The settings page now shows a customer's phone number and spending limits through the normal, signed-in way. Before, it asked over an internal address that it couldn't reach in production. I found no way to see another
customer's figures, and they don't reveal what calls cost Callora. The pull request can be merged. One sentence on the page should be corrected: a customer without an own number is told that calls use a shared
number, but with today's settings such calls are refused.

## After the review (main session)

Not rechecked by the reviewer.

- **1:** fixed. The card only says that there is no number yet.
- **2:** fixed with a comment, and a test that only server actions import the helper.
- **3:** fixed. The test checks that the answers aren't cached.
