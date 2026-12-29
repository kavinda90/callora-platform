# CAL-121 security review: calls at Vapi and saved cards at Stripe (part 2b)

Branch `cal-121b-vendor-copies`, commit f0a70c2 against `cal-121-erase-everything`. Reviewer: security-reviewer, 2026-12-29.

**Verdict:** PASS WITH NOTES. I found no way to delete a call or a card of another customer, or of one that isn't marked for deletion. Fix findings 1 and 2 before merging: one call that Vapi can't delete stops the job for all customers, and with a wrong key the job records every call as deleted.

*Run* means executed here, in a copy outside the repository. *Read* means by reading only. No request was made to Vapi or Stripe; their behaviour is taken from their public documentation. The full suites and the database check were run by the author, not by me.

## Findings

### 1. Medium: one call that Vapi can't delete blocks all later ones
`services/calling-service/src/services/deletedCalls.ts:40`, `vapiClient.ts:306` and `:349-351`. Vapi documents a 503 for a single call: "Failed to erase call recordings; the call was not deleted. Retry the request." The code takes every 503 as "Vapi is down" and ends the round. The oldest call comes first, so the next round starts with the same one. In a test with one call that always answers 503, four rounds asked for that call four times and never for the next (*run*). If the failure lasts, no later call of any deleted customer is deleted.

The same happens more slowly with calls that Vapi refuses (400, 422): they keep their place at the front, and 300 of them fill every round (*read*).

*Fix:* skip a call that answers 503 and go on, and end the round only after a few failures in a row. Don't always start with the same calls: for example, remember in memory when a call may be asked for again, as `workers/lostReports.ts` does. Add a test with one call that always fails.

### 2. Medium: with the key of another Vapi account, every call counts as deleted
`vapiClient.ts:354`, `deletedCalls.ts:45`. A 404 clears the id. If the stored key belongs to another account, Vapi should answer 404 for every call. With 20 calls that all answered 404, the job reported 20 deleted and cleared all 20 ids (*run*). The recordings and transcripts stay at Vapi, and nothing here can name them any more. `lostReports.ts:100-102` already guards against this case.

*Fix:* write down the 404s and clear their ids only if the same round also deleted a call for real, or there were fewer than 10 of them. Otherwise clear nothing and fail the job. Also set `maxRedirects: 0`, as other requests in this file do, so that a redirected answer can't count as a confirmation.

### 3. Low: a card saved after the deletion stays
`services/billing-service/src/routes/internal.ts:145-151` runs once. The daily pass erases our rows again, but doesn't ask Stripe again. A checkout page, card form or Stripe portal page that was already open can still save a card afterwards. For a late checkout, `lateCancel.ts` cancels the subscription and leaves the card (*read*). The data page says the card is erased.

*Fix:* call `removePaymentMethods` in `cancelLateSubscription` when the organisation has `gdprDeletedAt`. For the other two, repeat the removal once, a day later.

### 4. Low: `[REDACTED]` isn't written only by the erase
`deletedCalls.ts:20-21` says that it is. `callResult.ts:117-123` also writes it, when a result arrives just as the organisation is marked. If the erase then fails, for example because Stripe is down, that call is deleted at Vapi after an hour although the deletion can still be called off (*read*). It takes a rare coincidence and affects one call, whose text is already gone here.

*Fix:* also require the `GDPR_DELETE` audit row, as `eraseLateRows` does, or correct the comment.

### 5. Low: calls that are never found
- **Soft-deleted calls.** The job uses the client that adds `deletedAt: null` to `CallLog`, while the erase uses `rawPrisma`. Nothing sets `CallLog.deletedAt` today, so nothing is missed yet. *Fix:* use `rawPrisma`. Soft-deleted leads and campaigns do no harm, because the filter isn't added to relations.
- **Calls without a call log.** If Vapi's answer to a new call was lost and its first event arrives after the erase, the `ContactAttempt` is gone and `adoptVendorCall` stores nothing. The call stays at Vapi (*read*). *Fix:* accept it and write it in the plan, or keep open attempts until the late pass.

Calls without a transcript are not missed: the erase and the daily pass mark them too.

### 6. Low: the data page leaves out recordings and promises too short a time
`frontend/src/app/(dashboard)/settings/data/data-page-client.tsx:59`. The old text named call recordings; the new one says "Calls and transcripts". Callora doesn't switch recording off, and the export section of the same page says that the provider holds recordings. "Within a few hours" is also not always true: 300 calls an hour means 10 hours for 3,000 calls, and a call without a result waits two days.

*Fix:* "Call recordings, transcripts and phone numbers held by our calling provider, which we ask it to delete within a few days".

### 7. Low: the job shares its queue and the Vapi key with work that can't wait
- The numbers queue does one job at a time. 300 deletions take a few minutes, and over an hour if each answer takes close to 15 seconds. A new customer's phone number waits that long.
- The requests follow each other without a pause, on the key that also places calls. I found no documented limit for them. If they cause a 429 on a new call, `setBusy` pauses dialling for all customers for at least 30 seconds.
- The loop doesn't look at `stopping`, so each restart during a round uses the full 20 seconds. Nothing is lost, because the round can be repeated.

*Fix:* stop on `stopping`, pause briefly between requests, and use smaller rounds or a queue of its own.

### 8. Low: many saved cards can outlast the deletion request
crm-service waits 20 seconds for billing-service, and cards are removed one after the other. With dozens of cards the customer sees an error. Each removed card stays removed, so trying again finishes it. A second try while the first still runs may meet a card that was just removed; only `resource_missing` counts as done, and Stripe's page on detaching doesn't say which error it gives then. It ends in a 502 and another try (*read*).

*Fix:* remove a few cards at a time. After an error, look the card up and count it as done if it has no customer.

## Note for operators

The cards are removed at step 2, together with the cancellation and before the erase. If a deletion is called off after that, the customer must enter a card again, as they must subscribe again. D-033 covers the removal; the plan should mention this effect.

## Checked, without findings

- **Filters of the job.** I removed each of these in turn, and a test failed each time (*run*): the organisation's mark, the transcript marker, practice calls, the one-hour wait, the missing result. The write names both the row and the id.
- **Cards.** The route reads `gdprDeletedAt` itself and answers 409 before any request to Stripe; tests cover an unmarked and an unknown organisation. Both customer ids come from our database, by `organizationId`. They are only ever set from a customer created for that organisation. `TenantProvisioning.stripeCustomerId` isn't unique in the schema, but I found no code that could store another organisation's. Removing the customer from the Stripe listing makes tests fail (*run*).
- **Stripe's documentation.** Without a type, the list holds every type except `custom`, which Callora doesn't use. The code reads all pages. Callora never creates older card or source objects. Detaching is permanent. 25 requests per second per endpoint is far above what one deletion sends.
- **Vapi's documentation.** Deleting a single call answers with the call; only bulk deletion is described as running later. `deletion-failed` is handled.
- **Late events for a cleared id.** A report finds no call, is answered with 200 and stores or charges nothing. An opt-out is still saved, from the number in the signed event. Without its lead, an unclear one blocks the number for all customers, which is the safer mistake. Status and deletion events are ignored.
- **Other uses of `vapiCallId`.** The timer for lost reports skips cleared rows. Retries, follow-ups and exports don't run for a deleted organisation. The rows that hold copies of the id are erased.
- **Circuit breaker.** Deletions share `vapi-poll` with the demo page and the timer for lost reports, and can hold those up for 30 seconds. Placing calls and the reads for opt-outs have their own.
- **Production.** `bundles/io/src/index.ts:103-110` starts the worker and the schedule.
- **Logs.** Only our call log id, status and error code. No key, number, Vapi id or Stripe text.
- **Off-limits files, secrets, raw SQL.** No changes to off-limits files, no new raw SQL, and both keys are read through `getServiceSecret`.

## Summary for the human

The two deletions that can't be undone are aimed correctly: only customers marked for deletion are touched, for calls only after their text was erased here, and the tests notice if one of these conditions is dropped. The weak side is the opposite one: calls that should be deleted at Vapi but aren't. One call that Vapi can't delete would stop the job for everyone, and a wrong key would make the job record calls as deleted that still exist. Both are small changes and should be made before merging. The rest can follow, but correct the text on the data page before customers rely on it.

## After the review (main session)

Not rechecked by the reviewer.

- 1: a call that isn't deleted waits a day, and the round goes on; it ends after three failures in a row that aren't about the call.
- 2: ten or more unknown calls and none deleted keep their ids and fail the job. Fewer are logged with Vapi's id. No redirects.
- 3: a late checkout also removes the card. The rest is CAL-291.
- 4: the `GDPR_DELETE` audit row is required as well.
- 5: raw client; the late first event is CAL-291.
- 6: page text corrected. 7: a round ends after two minutes and on shutdown. 8: CAL-291.
