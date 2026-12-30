# CAL-301 security review: an email when the AI promised a call back

**Verdict: PASS WITH NOTES.** It can be merged. Settle finding 1 before the first call to a customer's lead, and finding 2 before several campaigns run at once.

Branch `cal-301-call-back-email`, commit ae96602, reviewed 2026-12-29 against `origin/main` (9f65b7b).
Run: all tests of calling-service (1,787), campaign-service (619) and notification-service (2,719), all pass, and their type checks, clean. The root tests failed once in `tests/crash-guard-process.test.ts`, which this branch doesn't touch, while this computer was busy; two later runs passed all 1,782.
No call was made and no email was sent. What Vapi's result looks like is still **not seen**.
D-037 itself was not reviewed.

## What was checked

| Question | Result |
|---|---|
| Who gets it? | Every admin of the lead's own customer with a confirmed address. Removed users, members and other customers' admins don't. Someone who unsubscribed from Callora's optional emails doesn't either |
| Whose data is in it? | The name and number of the call's own lead, and only reasons stored for this customer and this call. The campaign, where an old wrong link could point to another customer, isn't used |
| Can it be sent twice or in large numbers? | One email per admin and call, however often the AI uses the tool or the job runs. The claim is taken before sending, so a crash means no email, never two. More emails need more calls, and those have their own limits |
| Text from the call | Escaped in the email, and line breaks become `<br>`. The button always leads to our own Tasks page. A line break in the business name can't add a header, because the mail library replaces it. See 4 for typed links |
| Opt-outs and deletion requests | Checked again just before the claim: no email then. See 1 for the task |
| Demo, overdue and closing customers | None for a demo or a closing customer. An overdue one still gets it, like our other emails, and it is about their own lead |
| Logs | Template name, status and error code. No name, number, address or reason |
| Can the claim get in the way? | No. It has its own key, no number, no campaign and no units, and counts as an email. The checks for calls look at campaign and number, the retry check at the call's id, and the qualification has another key |
| Is the tool use in the result safe to trust? | Yes. The report is signed, or we read it from Vapi with our key. The customer and lead come from our own call log, and the result gives only the reason |

## Findings

### 1. Medium: someone who opts out after asking for a call back still has an open task
`services/calling-service/src/services/callTools.ts:523`, `services/campaign-service/src/workers/callCompletedWorker.ts:79`

A task made during the call stays as it is when the person then asks not to be called. The email is held back, but the Tasks page still says "Call back", with the number and no warning. A task made from the finished result does check for the opt-out.
The other way round, someone may say "no more robots, have a person call me". The AI may use both tools and promise the call. Then nobody gets an email, and the promise depends on the Tasks page again.
*Scenario:* a team member works through the tasks and calls someone who has just opted out.
*Fix:* when a lead is marked during or after a call, add a line to its open call-back task, such as "They also asked not to be called. Read the conversation first." Kavinda decides whether the email is then sent with the same warning or not at all.

### 2. Medium: sending can hold up everybody's calls
`services/campaign-service/src/workers/callCompletedWorker.ts:47` and `:92`

The emails go out one after the other, before the qualification, and the request has no time limit. The same worker runs all customers' campaigns, two jobs at a time in production. A slow mail server costs up to 12 seconds per admin, and a notification-service that accepts the request and doesn't answer costs minutes for each.
*Scenario:* notification-service hangs. Each call back then takes one of the two places for minutes per admin, and two of them stop the campaigns of all customers. The request without a limit is older, but until now it was one email per qualified lead.
*Fix:* a time limit on the request, about 20 seconds, and send to all admins at the same time.

### 3. Low: an email that certainly wasn't sent isn't tried again
`services/campaign-service/src/workers/callCompletedWorker.ts:81`

The claim stays also when notification-service couldn't be reached at all, for example during a restart. The task is there, but nobody is told, which is what CAL-301 is meant to solve.
The same happens if the job ran before a fuller report brought the call back: the job doesn't normally run again.
*Fix:* give the claim back if no request reached the service, as the qualification does, and let the job try again. With several admins, use one claim per admin.

### 4. Low: a caller's words arrive in an email from Callora
`services/notification-service/src/emails/callBack.ts:18`

The person on the phone decides what the reason says. HTML is harmless, but many mail programs turn a written web address or phone number into a link by themselves. The text says "as the AI understood it", which helps.
*Scenario:* someone tells the AI that they want to talk about an invoice and names a web address. The admin sees it in an email they trust.
*Fix:* add that Callora hasn't checked this text, and take web addresses out of the reason in the email. The task can keep them.

### 5. Low: the email may say more than was promised
`services/calling-service/src/services/callResult.ts:205`

If the tool failed during the call, the AI was told not to promise anything. The finished result still makes the task, and the email says that the AI "told them that someone from your team will call back".
*Fix:* nothing urgent, because calling them is right anyway. "They asked for a person" would be true in both cases.

## Do the tests prove what they say?

Yes for the main points: one email per confirmed admin with three requests and three runs of the job, two of them at the same moment; none for another customer's event, another call, a failed request or an opt-out; a failed email doesn't stop the others; nothing personal in the logs. The test data has a member, an unconfirmed admin and another customer's admin, and none of them gets an email. In calling-service: one task however often the report comes, none for a demo or after an opt-out.
Not tested for this email: a customer being deleted, a demo call in campaign-service, and an opt-out that comes after the task was made. I read the first two, and they are right. The third is finding 1.

## Summary for the human

When the AI promises a call back, each of your customer's admins gets one email with the name, the number and what the person wants. It can't reach another customer, and nobody can use the AI to flood an inbox. Two things to improve. If the person later says that they don't want to be called, the task must say so, or your customer's team may call them anyway. And a mail service that hangs must not hold up everybody's campaigns. On the test call, ask for a person and check that the task and the email arrive.

## After the review (main session)

- **1:** fixed: no email, and the open task starts with "Don't call". Whether the email should go out with that warning is Kavinda's decision.
- **2:** fixed: at most 20 seconds, all admins at the same time. The "qualified lead" email has the same limit now.
- **3:** fixed: one claim per admin; an email that was certainly not sent is tried again with the job, after everything else.
- **4:** fixed: web addresses are left out, and the text is marked as not checked.
- **5:** fixed: the email says that they asked for a person.
- **Tests** added for these, a customer being deleted and a demo.

Not rechecked by the reviewer.
