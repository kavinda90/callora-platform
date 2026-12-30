# CAL-308 security review: campaigns, deleted deals and tasks, and new connections in the audit log

**Verdict: PASS WITH NOTES.** The protection of connections (CAL-084) is as strong as before, nobody can choose who is named in a row, and a row that can't be written never holds back a stop. The notes are low and can wait.

Branch `cal-308-audit-rest`, commit a7bebb0, reviewed 2026-12-30 against `origin/main` (246f892).
Run: all tests of calling-service (1,811), crm-service (403, 5 skipped), campaign-service (654) and the root tests (1,785), all pass; type checks of `shared` and the three services, clean.
Not run by me: anything with a real database, and a real connection to Google, Microsoft or GoHighLevel.

## What was checked

| Question | Result |
|---|---|
| CAL-084 protection | Unchanged: signature, kind, time and browser key are checked in the same order, and before anything new is read. The new fields are inside the signed part |
| Choosing the person or organisation | Not possible. Both come from the verified sign-in when the connection is started, and from the signed state when it ends. The provider can only be Google or Outlook |
| Started before the deployment | Works. Such a state has no user, so the connection is saved without a row. A newer state read by an older service works as well |
| What the vendor sees | The state is signed, not encrypted. It now also holds the user's ID, no name and no email address. See 1 |
| What the customer sees | "Callora support" for an operator's change, not which operator |
| Contents of the rows | IDs, names of settings, the number of leads and the provider. No names, phone numbers, email addresses or tokens |
| A row that can't be written, or a slow one | Start and stop are saved first, and the error is only logged. A slow row delays the answer, not the stop. For follow-ups the row comes first: a slow one delays the calls, a failed one doesn't prevent them |
| `stopReason.ts` | Not confused. It looks only for `WORK_PAUSED_`, `WORK_STOPPED_` and exactly `CAMPAIGN_RUN_STARTED`; the new names match none of them |
| Tenant isolation | Good. Another customer's campaign answers 404. For deals and tasks the answer stays 200, but nothing is deleted and no row is written |

## Findings

### 1. Low: the operator's ID goes to the vendor
`shared/src/oauthConnect.ts:48`

If an operator starts a connection while signed in as the customer, the operator's internal ID is in the address that the browser opens at Google, Microsoft or GoHighLevel, and in the one it comes back to. Both can be in access logs. Everywhere else this ID is only for us. It is a random ID, so it can't be used for anything and names nobody.
*Fix:* put only the mark "operator" in the state and look up nothing, or accept it and say so in the comment. If the exact operator is needed, encrypt this field with the function that already protects the vendor tokens.

### 2. Low: some rows say that something happened when nothing did
`services/campaign-service/src/routes/campaigns.ts:135`, `services/campaign-service/src/routes/campaigns.ts:499`, `services/campaign-service/src/routes/campaigns.ts:543`

- "Stop" is written also for a campaign that wasn't running or was stopped before.
- "Follow-ups started" is written also if no call is due.
- "Changed" is written also if no setting was sent.
- Connecting an account again is written as "created".

*Scenario:* in a dispute the log seems to show that a person stopped a running campaign, when it had long been finished.
*Fix:* write the stop only if the status changed, the others only if there was something to do.

### 3. Low: what still leaves no row
`services/campaign-service/src/routes/campaigns.ts:73`, `services/campaign-service/src/routes/campaigns.ts:274`

Creating a campaign and searching for new leads, which costs money, aren't recorded. The backlog names only imported leads, deals and tasks.
*Fix:* add both to the rest of CAL-308.

## Do the tests prove what they say?

- **Campaigns:** yes. The four rows, no name or number in them, another customer, a start that lost against another one, an operator, and a stop whose row fails.
- **Deleted deals and tasks:** yes, with another customer's item and one that doesn't exist.
- **Connections:** yes. The person and the operator are named, a failed row doesn't undo the connection, and no token or address is in the row. That an older state leaves no row isn't checked, only that it still works.
- **Missing:** a test that a paused campaign keeps its reason when a new row is written after it. The code is right today, but a new name that starts with `WORK_PAUSED_` would break it unnoticed.

## Recheck of CAL-291 finding 1 (f7a60c4, PR 211)

Fixed. The step key of a kept claim without a campaign becomes the row's own ID, in the same statement that empties the number. The statement is parameterised and limited to the one organisation, and it can be repeated. Keys of campaign calls stay, because the late event needs them, and they hold no number. If a new claim is saved at the very moment between deleting and emptying, it loses its number too and goes with the next pass, which is harmless. The integration check now uses a key with a number and looks for the number in the whole row; I read it but didn't run it.

## Summary for the human

The customer's audit log now also shows who started, stopped or changed a campaign, who deleted a deal or task, and who connected a calendar or GoHighLevel. Changes by our support are marked. Nothing about it weakens the connections or can stop a campaign from being stopped. A few entries appear although nothing really changed; that can be tidied up later.

## After the review (main session)

- **1:** accepted: a random ID. The code now says that the vendor can read it.
- **2:** fixed for stopping a stopped campaign and for settings without a change; the other two are in CAL-308.
- **3:** fixed: a new campaign and a lead search leave a row.

Not rechecked by the reviewer.
