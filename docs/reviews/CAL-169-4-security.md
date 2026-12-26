# CAL-169 PR 4 (with CAL-157) — security review

Branch `cal-169d-automations`, `git diff origin/main...HEAD` at 341e9f4. Reviewer: security-reviewer · 2026-12-26
Plan: `docs/plans/CAL-169-email-claims.md`, "Automations (CAL-157)" and section 8. Decisions D-012 and D-016.

**Verdict:** PASS WITH NOTES

I found no way for one step of a run to be emailed twice, and no way for one organisation to read or change another's automations. The PR can be merged because `EMAIL_AUTOMATIONS_ENABLED` is false. **Findings 1 to 5 must be settled before automations are switched on**; finding 2 needs an answer from the owner. No off-limits file, migration or dependency is touched.

"Run" means I ran the built worker or timer on a separate Postgres 17 and Redis, with a fake mail server and the switch on. "Read" means I only read the code.

**Today no automation can email anyone, even with the switch on** (finding 5). Findings 1 and 3 therefore become real when a trigger passes a person.

## New, or in code this PR rewrote

### 1. High, before the switch: one email can crash `io`, and with it calls and billing, up to 12 times
`workers/emailAutomationWorker.ts:189-193`, `routes/emailMarketing.ts:1030` (template `htmlBody`), `lib/mergeTags.ts` (`max`)

PR 3 fixed this for campaigns (500,000 characters when saved, 1,000,000 when built). Automations have neither limit. `renderMergeTags` is called without `max`, a template's `htmlBody` and `subjectOverride` are limited only by the 5 MB request limit, and values from the run's context aren't shortened.

*Run*, with the 384 MB heap of production:

| Template | Runs at once | Result |
|---|---|---|
| 4.9 MB of plain text | 4 | sent, 386 MB peak |
| 216 KB: `{{company}}` 18,000 times, a name of 500 `&` | 1 | out of memory |
| 4.4 MB: `{{company}}` 400,000 times, a name of 100 letters | 1 | out of memory |

The try is counted before the crash, and the run is taken again after 2, 4, 8 minutes and so on (read). So one run can crash the process 12 times, and every other run of that automation does the same.

**Fix:** use `MAX_BODY` in `templateSchema`, limit `subjectOverride` to 998, pass `max: 1_000_000`, and end the run as `FAILED` on `TooLargeError` without trying again. Cut text values from the context at 500.

### 2. Medium, compliance, before the switch (owner's decision): switching an automation off doesn't stop its emails
`workers/emailAutomationWorker.ts:83-94`, `lib/email.ts:202-208`

*Run:* an automation with `active: false` and `deletedAt` set still sent its email. A customer who notices a wrong text or a list without consent switches it off, and people already in it keep getting email, for up to 50 steps with waits of up to 365 days. The page says "Deactivated". The steps can't be changed either (409), and nothing in the app stops a run. The only ways out are deleting the template, or each person opting out.

Deleting a contact doesn't stop its run either (read): the row goes, but the address stays in the run's context and is still emailed (`crm-service/src/routes/contacts.ts:83`).

Opt-outs, suspension, closing and quota do still stop each email. **Recommended:** switching off stops the runs under way (as `PAUSED`, with an audit row), and the claim's transaction also checks `active` and `deletedAt`. If the owner decides otherwise, the page must say that people already in it go on, and there must be a separate way to stop them.

### 3. Medium, compliance, before the switch: the opt-out check compares text, but the mail server gets a parsed address list
`workers/emailAutomationWorker.ts:171`, `lib/email.ts:202, 226`, `routes/emailMarketing.ts:1291-1293`

`context.email` isn't checked, and `ctx.data` may overwrite it. Nodemailer reads it as a list. *Run*, with `optout@x.test` opted out:

| `context.email` | Sent to |
|---|---|
| `optout@x.test` | nobody, correct |
| ` optout@x.test` (a space in front) | the opted-out person |
| `Jo <optout@x.test>` | the opted-out person |
| `a@x.test, optout@x.test` | both, with one claim and one unit |

**Fix:** trim the address and accept exactly one plain address, both in `enqueueAutomationRun` and in the worker. Put `email` and `contactId` after `...publicContext(ctx.data)`. Give nodemailer `{ name: "", address }`, not text to parse.

### 4. Medium, before the switch: one customer's automation can hold up everyone else's
`workers/emailSweep.ts:81-98`, `workers/index.ts` (`concurrency: 4`)

The timer takes the 500 oldest runs by `triggeredAt`, for all customers together. *Run:* one customer had 600 older due runs and another had one. 500 jobs were queued, none for the other customer. Four at a time, each with two connections to the mail server, takes far longer than a minute for a large customer, and older runs always come first. Someone with 50,000 runs in a sequence delays all others for hours.

**Fix:** take a limited number per organisation (`row_number() OVER (PARTITION BY "organizationId" ORDER BY due time)`), and order by the due time.

### 5. Medium, before the switch: the triggers on the page don't work
`routes/emailMarketing.ts:1272`, `workers/emailCampaignWorker.ts:405`, `automations/triggers.ts`

`enqueueAutomationRun` has one caller, a finished campaign, and it passes no address. That run walks to `COMPLETED` without sending, with only a log line. Nothing calls it for a qualified lead, a won deal or a new contact. The page now describes all four in plain words, so a customer would believe that people are being emailed. The gap is older; the wording is new. **Fix:** connect the triggers under a backlog item of their own, or offer only those that work. That work needs findings 1 and 3, and a rule for a trigger that fires twice for one person: each run has its own claim key.

### 6. Low: an email that went out can be shown as failed
`workers/emailAutomationWorker.ts:116`

*Run:* on the 12th try the mail server accepted the message and saving failed three times. The run became `FAILED`, the claim stayed `CLAIMED` (the timer makes it unknown later), and there was no `EmailLog` row. Nobody is emailed twice, but D-012 wants the person marked for checking. **Fix:** before failing at line 116, look at the attempt, as lines 98-102 do, and leave a `CLAIMED` one for the next look.

### 7. Low: small gaps in the tests
I removed 19 conditions one at a time. The unit tests noticed 14. Not noticed:

- `organizationId` in `PATCH /automations/:id`. The crash check covers it.
- `status` in `changeRun`, and `status` in `move`. Each covers for the other, so one alone isn't a hole.
- `deletedAt: null` for the template. Deleting the template is the only way to stop a run today, so this one matters.
- the check against a second `UNKNOWN` row in `EmailLog`

**Fix:** a unit test for the deleted template and for `PATCH` from another organisation. Also add cases for findings 1 to 4.

## Older

**8. Low (CAL-190):** the subject is built with `renderMergeTags`, so customers see `&amp;`. *Run:* a line break in a name becomes a space in the subject and adds no header. Use `renderSubject`; it is one line.

**9. Low:** `POST` and `PATCH /automations` answer 500 with `err.message`, which can hold database text (`routes/emailMarketing.ts:1160, 1241, 1261`). `GET` is fixed in this PR. Use `campaignFailed`.

**Already filed, and still conditions for the switch:** unsubscribe link and postal address (CAL-127, CAL-140), spend cap (CAL-128). `meterAndCharge` and the claim check the monthly allowance, not the spend cap.

## Notes, no change needed

- **`PATCH` counts runs and then writes.** A run would have to be created, queued by the timer and send its first email between those two queries. I see no realistic way. A row lock on the automation would close it. `PAUSED` runs aren't counted, which is right only while nothing can resume them. Whoever adds "resume" must save the steps on the run.
- **Templates can change during a run.** That changes the text of emails not yet sent, never their number.
- **The report for a failed run doesn't hold the run id.** `reportError` drops the error's text (seen in the output). The id is in the log line just before it.
- **`tick-<run>-<step>`** appears in the log when a job is done. It holds two ids and no address.

## The questions

1. **Never twice:** holds. The take, the unique claim key and the check of status and step inside the claim's transaction each stop a second copy. A failed save ends as `UNKNOWN`, except for the label in finding 6. Queueing the same step again adds nothing. Branches only go forward, also for stored ones. A wait of a fraction of a day gives a time with decimals; *run:* 300 such runs, all matched their stored time again.
2. **Compliance:** opt-outs (own and global), a blocked organisation and the allowance are checked in the claim's transaction. Exceptions: findings 2 and 3.
3. **SMTP table:** correct, read against nodemailer 6.10.1. "Certainly not sent" is a 4xx or 5xx answer to `MAIL FROM`, `RCPT TO`, `DATA` or the finished message, a failed login or name look-up, or a connection never made. A lost connection carries the command `CONN` and is unknown, even when the server's last line was a 4xx. Timeouts are unknown.
4. **Tenants:** the worker takes the organisation from the run's row and uses it for the template, contact, claim and log. The raw SQL is parameterised and filtered. `PATCH` filters both its count and its write. The timer works for all organisations by design and reads only ids and steps.
5. **Internal keys:** a trigger can't set one, and merge tags and branches can't read one. HTML in values is escaped. Size: finding 1.
6. **Denial of service:** finding 4. With the queue down, the first add that takes 10 seconds ends the round, so it costs 10 seconds, not 500 times 10. A queue that is slow but works could keep the timer busy for longer, and `expireClaims` waits with it; `core` runs that too.
7. **Logs and answers:** no address, vendor text or step key in what this PR logs, reports or saves as an error. `EmailLog.error` holds only the SMTP code. Finding 9 for older answers.
8. **Frontend:** addresses are shown as text, and only the customer's own. The builder keeps branch targets right when steps are added or removed, and the server checks again. See findings 2 and 5 for the wording.
9. **Tests:** good for the central rules; see finding 7.

## What was run and what was not

**Run:** the cases above, and 19 changed conditions against five groups of unit tests in a scratch copy. **Only read:** the frontend, the `PATCH` race, the 12 repeated crashes, the shutdown. **Not run:** the crash check with its 204 cases and the full test suites (already run by the main session), the frontend's type check, a real mail server.

## Summary for the human

Each automation email now goes out once at most, also after a crash or with two workers, and I couldn't break that. The change can be merged because automations stay switched off. Before they are switched on, four things need fixing: a template with very many merge tags can crash the process that also runs calls and billing; an address with a space or a name in it gets past the opt-out list; one large customer can hold up all others; and the triggers offered on the page don't lead to any email yet. You also have to decide what happens to people already in an automation when the customer switches it off. Today they keep getting its emails. I recommend stopping them.

## After the review (main session)

Merged with automations switched off. Every finding is in CAL-201, as a condition for switching them on; the address and
subject questions also touch CAL-190.
