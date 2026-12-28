# CAL-044 security review: email events in the wrong order

**Verdict: PASS WITH NOTES**

Branch `cal-044-event-order` (PR #143), commit a8123ab, reviewed 2026-12-27 against `origin/main`.
A late event no longer hides a bounce or complaint, and I found no stop, suppression, penalty or counter that
this change loses or counts twice. Nothing blocks the merge. All findings are Low; 2 and 3 are older than this branch.

*Run* = tried in a throwaway copy with a private Postgres 17. *Read* = by reading only.
All paths are in `services/notification-service/src/`.

## Findings

### 1. Low: the unsubscribe link still overwrites a complaint or bounce
`routes/emailCompliance.ts:57-67`

The link sets `UNSUBSCRIBED` on the campaign email and on the email log whatever their status is. After a
complaint, both rows say `UNSUBSCRIBED`, although the plan says that the rule covers them. The block on the
address isn't affected: the complaint stays on the suppression list, and so does its time on the campaign email.
The email log has no time of its own, so there the complaint is no longer visible.

*Run:* complaint, then the link: both rows `UNSUBSCRIBED`; both suppressions present.
*Fix:* add `mayBecome(EMAIL_SEND_ORDER, "UNSUBSCRIBED")` to both status writes, and set `unsubscribedAt` and the
counter separately, as the webhook now does. The rule skips `QUEUED`, so keep the time in its own write.

### 2. Low (older): "stop on click" is missed when Resend's click event comes first
`routes/coldEmailTracking.ts:74-90`, `routes/resendWebhook.ts` (cold branch)

Only the link route stops the person, and only on the first click. If Resend's own click event is saved before
the visit reaches us, the visit isn't the first click and nobody is stopped: they get the next steps although the
customer chose to stop on a click. It was so before; the new shared write also closes the small gap in which
both used to count as first. It needs Resend's click tracking to be switched on for the domain.

*Run:* missed 28 of 60 times when both arrived together, and 60 of 60 when the event was 3 ms earlier.
The old behaviour: *Read*.
*Fix:* do the stop in `applyColdSendPlan`, in the same transaction, whenever the plan is a click. That also covers
a crash between the click and the stop.

### 3. Low (older): the send worker and a reply or a stop can deadlock
`workers/coldSendWorker.ts:543-553` against `lib/coldSendEvents.ts:142-172` and `routes/coldEmailInbound.ts` (stored reply)

The worker writes the email, the sequence and then the person. A bounce, complaint or reply writes the person
and then the sequence. If one arrives for an earlier email while the next one to the same person is being saved,
the database ends one of the two. An event is tried again after its 500. If the worker loses, the email has
gone out but its Resend id isn't saved: the step becomes "unknown", and later events for that email no longer find
the row, so its penalty and counters are missed. The address is still suppressed.

**Opens and clicks don't add to this:** they never lock the person. *Run*, with stand-ins for the worker's and the
reply's writes in the same order: no deadlock in 80 rounds of opens, clicks, bounces, complaints and replies at once;
deadlocks only when the worker's writes were added, always between it and a reply or a stop. The load was far
heavier than real use.
*Fix:* in the worker, call `moveOn` before the sequence's counter, so that everybody writes person, then sequence.

### 4. Low: opening an email with an unknown result hides why the person is held
`lib/emailStatus.ts:13`, `routes/coldEmailSequences.ts:504-516`

An open now changes `UNKNOWN` to `OPENED`; before, only a click changed it. The sequence page lists held people by
the status `UNKNOWN`, so the note disappears while the person stays held without a next date. Nothing is sent
twice: that check uses the claim, not this status. `FAILED` changes too, but such an email never went out.

*Run:* the status change. *Read:* the page and the claim.
*Fix:* leave `UNKNOWN` out as `QUEUED` is, or let the page look at the claim's state.

### 5. Low: gaps in the tests
`__tests__/coldEmailSecrets.test.ts`, `resendWebhook.test.ts`

Of 21 deliberate mistakes 9 left the four related test files green (*Run*):

- the status write without the email's id, in cold and in campaign emails: every customer's emails would change;
- "stop on click" for everybody, or although the customer didn't choose it;
- the open route: repeated opens not counted, the first counted twice, or an open saved as a click;
- the campaign's counter written outside the transaction; `contact.unsubscribed` not handled for campaign emails.

*Fix:* seed a second email and person of another customer and compare them at the end; add a test for the open
route (first, second, after Resend's event); one click with `stopOnClick: false`; let the counter fail once.

### 6. Info: an open before the save is never shown as `OPENED`
`lib/emailStatus.ts:9-12`

The first open sets its time while the email is `QUEUED`, so later open events do nothing and the status ends as
`DELIVERED`. The time and counter are right. Also, the comment isn't exact: the save itself finds its row by id,
whatever the status. What looks for `QUEUED` is the step that marks an interrupted email as `UNKNOWN`
(`hold` in `coldSendWorker.ts`, and `coldSendAdhoc.ts`). The exception is right for that reason. *Run* and *Read.*

## The questions

- **Missed or counted twice, also after a 500:** no. Each kind of event is claimed by its own empty time in the same
  transaction as the counter, the stop and the penalty. Campaign emails gain from this: before, a failure between
  the two writes lost the count. *Run:* your script in my own copy, 60 rounds with every event sent twice at once
  and then again: all statuses and all counters right.
- **`QUEUED`, `UNKNOWN`, `FAILED` and a bounce or complaint:** such a row has no Resend id, so an event can't find
  it, before or after this change. The address is suppressed all the same. The workers' save finds its row.
- **Stops:** a bounce or complaint also stops someone who had replied, finished or was paused, and never replaces
  an unsubscribe. An unsubscribe event after a complaint isn't counted again; the person is stopped already.
- **Out of office:** only somebody who is `REPLIED` at that moment is resumed, in one guarded write, so not after an
  unsubscribe, complaint or bounce, whichever comes first. *Read.*
- **Public open and click requests:** still need a signed link. They can now do less: a click no longer hides a
  bounce or complaint or changes a person who was stopped. The one new effect is finding 4.
- **Values passed to Prisma:** every status in both lists exists in its table's type. *Run* against Postgres.
- **Tenant isolation:** rows are found by Resend's id in a signed event or by a signed link, and written by their own
  id. The email log changes only when all rows found belong to one owner, as before.
- No migration, no new secret or personal data in the logs, no change to signature checks or suppression.

## Tests run

notification-service 2675 passed. Root and frontend tests were not run: the change doesn't touch them. Building
with the generated Prisma types showed one type error in `workers/emailAutomationWorker.ts:196`, which this
branch doesn't change.

## Summary for Kavinda

Email events can arrive in the wrong order. Until now a late "delivered" could hide that somebody had complained or
that an address doesn't exist. This change fixes that, and it is safe to merge. People who must not be
emailed are still blocked. What is left is small: the unsubscribe link can still hide a complaint in the
statistics, "stop on click" can miss a click if Resend reports it first, and a few tests should be added.

## After the review (main session)

Fixed, not looked at again by the reviewer: 1 to 6. The type error in `emailAutomationWorker.ts` belongs to CAL-043 (service typechecks don't check Prisma calls).
