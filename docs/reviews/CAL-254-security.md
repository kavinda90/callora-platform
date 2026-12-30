# CAL-254 security review: who set up each webhook

**Verdict: PASS WITH NOTES.** It can be merged: no other customer's data is shown and no secret is stored. Settle finding 1 before go-live, because a former admin's webhook that was added through Zapier looks harmless in the list.

Branch `cal-254-webhook-owners`, commit caa1960, reviewed 2026-12-29 against `origin/cal-287-usage-notice` (fd3ad43).
Run: all tests of crm-service (392, and 5 skipped), billing-service (941), calling-service (1,787), campaign-service (646) and the root tests (1,782), all pass; type checks of the four services, clean.
Not run: the frontend's type check (its packages aren't installed here), and anything against a real database.

## What was checked

| Question | Result |
|---|---|
| Tenant isolation | Webhooks, audit rows and users are all read for the caller's own customer. An audit row of another customer for the same webhook is ignored, with a test |
| What is shown, and to whom | Admins only: the name, or the email address if there is no name, and whether the person is an admin now. Members get the list as before. For a removed person the name stays and the made-up address isn't shown |
| Address changed later | The person who changed it is shown. Pausing doesn't change the name |
| Secret rotated | Changes nothing here, which is right: the data goes to the address, whoever knows the secret |
| Operators | Shown as "Callora support", without saying which operator |
| Secrets in the audit log, export or logs | Neither the Zapier key nor the signing secret is written. The webhook's own address is, as it already was for webhooks added on the page. The export still leaves the Zapier key out |
| Load | One read by webhook id, which has an index, and one of the users. Only the columns that are needed |
| Zapier key ends with the admin | Yes. It is removed in the same step in which someone leaves or loses admin access |

## Findings

### 1. Medium: a former admin's webhook through Zapier gets no warning
`services/crm-service/src/lib/webhookOwners.ts:62`, `frontend/src/components/team-manager.tsx:22`

Every webhook added with the Zapier address reads "Set up through Zapier", in grey and without a warning. Any admin can see that address, and it accepts any https address, not only Zapier's. After the admin leaves, the key ends, but the webhook goes on sending. Zapier can't remove it either, because its key is no longer valid.
The team page makes this worse. When someone is removed as admin, it says that the webhook list "shows which ones they set up", also through Zapier. For those it doesn't.
*Scenario:* an admin adds a webhook to a server of their own with the Zapier address and leaves. The remaining admins check the list as told, see "Set up through Zapier" and leave it. Lead and call data keeps going out.
*Fix:* removing an admin is in the audit log, and its row says when the Zapier key was removed. Warn at every Zapier webhook that is older than the last such row: "Added through Zapier before an admin left. If you don't know this address, pause or delete it." Change the text on the team page: those added through Zapier don't show who added them.

### 2. Low: the answer can be wrong when an audit row is missing
`services/crm-service/src/lib/audit.ts:33`, `services/crm-service/src/routes/webhooks.ts:153`

The audit row is written after the change, and a failure is only logged. If the row for a new webhook is missing, the page says "not recorded", which is honest but gives no advice. If the row for a changed address is missing, the page names the earlier person, who may still be an admin, so there is no warning.
Also, sending the same address again counts as choosing it. Our page doesn't do that, but a direct request can.
*Fix:* write the change and its row in one step for new webhooks and changed addresses. Record an address only if it changed. Give "not recorded" the same advice as a former admin's.

### 3. Low: an operator can take the Zapier address with them
`services/crm-service/src/routes/webhooks.ts:91`

Someone from Callora who is signed in as the customer can show the address too. It keeps working after their short session, and showing it leaves no record. For API keys this is refused for the same reason (`services/auth-service/src/routes/developerKeys.ts:88`). This was possible before, but now there is a button.
*Fix:* refuse it for operators as with API keys, and write an audit row when an admin shows it.

### 4. Low: the Zapier address can't be changed when it has leaked
`frontend/src/app/(dashboard)/settings/webhooks/webhooks-client.tsx:271`

The page says "Keep it secret, like a password", but the only way to get a new one is that an admin loses access. The text also leaves out that the address can delete webhooks, and that connected Zaps need the new address after a change.
*Fix:* a button "Make a new address", and the two missing facts in the text.

## Do the tests prove what they say?

Yes. They use the real route and cover former and removed admins, a changed address, pausing, operators, no record, another customer's record and members. The Zapier test adds and removes a webhook and checks that the key isn't in the rows.
Not tested: a failed audit write (finding 2), and a Zapier webhook after an admin has left (finding 1), which is the case this task is about.

## Recheck of CAL-287 (4b9d88b)

**PASS WITH NOTES.** It can be merged.

| Finding | Now |
|---|---|
| 1. Trial | Solved: one function works out the limit for the check and for the notice, tested at $1.49 and $1.50. The share of the money is shown instead of "No limit" |
| 2. Press Start | Solved |
| 3. Notice comes late | Solved: it appears once less than one call's 50 cents is left, tested on both sides. The 50 cents are now set in calling-service and in billing-service, so a changed setting must reach both |
| 4. Texts | Solved, and the spending limit comes first |
| 5. Slow billing-service | Solved: the page no longer waits |
| 6. Call minutes | Solved, with the same function that stops the calls |

Two small new points, both Low (`services/billing-service/src/services/usage.ts:47`, `:53` and `:56`):
- The minutes are added up from the month's calls on every page load, though the notice doesn't use them. Work them out only for the billing page.
- For a trial, the heading is "Used in your trial", but searches and emails are counted for the calendar month. A trial that runs over the 1st shows too few.

**Correction to my CAL-302 recheck:** I wrote that the contact's page shows its open tasks without the do-not-call warning. It doesn't show them: it only gives their number, and the component that would list them isn't used anywhere. Filing the rest as CAL-304 with a low score is right.

## Summary for the human

Admins now see who set up each webhook and are warned when that person is no longer an admin. That works for webhooks added on the page. Those added through the Zapier address only say "Set up through Zapier", also when a former admin added them, while the team page tells you that the list shows it. Please have that corrected before go-live. No secrets are stored, and no other customer's data is shown. The usage notice is ready to merge.

## After the review (main session)

- **1:** fixed: a webhook added through Zapier before the address was last replaced gets the warning too. Team page text corrected.
- **2:** fixed: an address and its audit row are saved together. A webhook without a record says what to do.
- **3:** fixed: an operator doesn't get the Zapier address.
- **4:** text corrected; replacing the address from the page is in CAL-305.

Not rechecked by the reviewer.
