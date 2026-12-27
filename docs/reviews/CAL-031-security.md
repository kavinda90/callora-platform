# CAL-031 security review: the text of a reply is read from Resend

Branch `cal-031-reply-text`, commit d31475c against `origin/main`. Reviewer: security-reviewer, 2026-12-27.
Plan: `docs/plans/CAL-031-reply-text.md`.

**Verdict:** PASS WITH NOTES. It can be merged while cold email is off. Findings 1 to 4 must be fixed before it is switched on.

*Run* means the real code with a fake database, queue and Resend. *Read* means by reading only. No real Postgres, Redis, Resend or Gemini was used.
Paths are in `services/notification-service/src/` unless they say otherwise.

## Findings

### 1. Medium: an email can still go out while the reply is unread
`routes/coldEmailInbound.ts:256-261`, `workers/coldSendWorker.ts:88,116,226,425,524`. The hold is only a date, and the send worker never looks at that date.
- *Run:* a job that was queued before the hold still sent its email to a person held for 12 hours.
- *Run:* a hold set while an email is being sent is overwritten: the next email was due at once with a wait of 0 days, and after 30 minutes when Resend had
  not taken the email. With a wait of 3 days the hold doesn't matter.

Before this change a reply stopped the person at once, and the worker does check that.
*Fix:* in `coldSendWorker.ts`, stop early and in the claim's transaction when `nextSendAt` is empty or in the future. Where the worker writes a new date, keep a later one
that is already there.

### 2. Medium: outreach goes on, calls included, while the reply is unread
`routes/coldEmailInbound.ts:256-261`. *Run:* after a failed read the person's `OutreachRecipient` was still due. Only `ColdRecipient` is held, and outreach doesn't
use its date (*read*, `workers/outreachOrchestratorWorker.ts:164`). A reply to an outreach email therefore holds nothing. For up to about 17 hours the person can
get the next email or a phone call, although they may have asked us to stop.
*Fix:* in the same branch, also move `nextActionAt` of this organisation's ACTIVE `OutreachRecipient` rows with `recipient.email`, when it is earlier than the hold.
The orchestrator must keep a later date too, as in finding 1.

### 3. Medium: a reply that is given up doesn't stop a sequence with "stop on reply" off
`routes/coldEmailInbound.ts:116,290`. *Run:* a reply that was too large was stored without text, and the person stayed ACTIVE with their old, due date. The next email goes
out although nobody has read the reply. The same happens after 17 hours, once the last hold ends. The note on the page is the only sign.
*Fix:* when the text was given up (not when the mail is really empty), set `nextSendAt` to null whatever `stopOnReply` says, so that a person has to look.

### 4. Medium: nothing limits how many replies are read at once
`lib/resendClient.ts:322-334`. The reads take no turn and have no limit of their own.
- **Memory.** *Run:* several dozen large mails at once needed more memory than the whole `io` container has (512 MB, `docker-compose.compact.yml`). That process also
  handles live calls and billing.
- **The shared send limit.** *Run:* 30 reads began at the same moment. When Resend refuses some of them, `holdRequests` makes every customer's email wait. With a long
  `retry-after` (20 seconds in the test) a customer's email was given up as "busy". It is tried again later, so it is late, not lost.

*Fix:* read one reply at a time, about 500 ms apart, conversion of the HTML included. After about 5 seconds of waiting, answer 503 as for any failed read. That also keeps to the
two requests a second that `lib/resendRate.ts` leaves over.

### 5. Low: Gemini also judges our own quoted email
`lib/coldEmailAi.ts:151`. *Read:* the words are looked for in the person's own text only, but Gemini gets the first 4,000 characters of the whole mail, with our quoted text and its
"Unsubscribe" footer. A short "sounds good" above it can be judged as an opt-out, or as interest because of our own offer. Every quote is also paid for.
*Fix:* export `ownText` from `lib/optOut.ts` and send that, or the whole text if nothing is left.

### 6. Low: one email can be stored twice
`routes/coldEmailInbound.ts:116,265`. *Run:* two events for one email; the first failed, the second stored the text, and the first gave up 18 hours later. A second reply without text was
stored, because the claim covers the text. It is counted twice only if the person was made ACTIVE again in between, for example after an out-of-office reply (*read*).
*Fix:* before storing a given-up reply, look for one with the same `sendId`, `fromEmail` and `subject` received since `seen.receivedAt`, and close the event if there is one.

### 7. Low: the replies route sends every text in full, and the page shows none
`routes/coldEmailSequences.ts:694-706`. *Read:* 50 replies of 100,000 characters are about 5 MB for each page view. The page only needs to know whether there is a text.
*Fix:* `select` the fields that the page shows, and return `hasText` or a short start of the text.

### 8. Low, known (CAL-121): replies are neither erased nor exported
`services/crm-service/src/services/orgDeletion.ts:248-362`, `orgExport.ts:25-73`. *Read:* `ColdReply` is in neither. That was so before, but the rows now hold what people wrote.
The backlog row already names cold-email replies and is due before go-live. Nothing new to build here; keep it a condition for cold email.

## Answers

1. **The request.** The id can hold only letters, digits, `_` and `-`, so it can't change the address (*run* by the branch's tests). Redirects aren't followed. The time limit of 8 seconds also covers the body.
   The 5 MB are counted after decompression. Logs hold only the event id and safe fields of the error, never the key, address or text. Memory and send limit: finding 4.
2. **Failures.** No way was found to lose a reply while Resend keeps to its documented attempts. A failed attempt followed by a good one stores and counts one reply (*run*). Two attempts of the same event at once can't store two
   (*read*). If the first of them then can't queue its job, the second closes the event, and the daily check of CAL-216 queues it (*read*). A PENDING person has had no email in this sequence, so there is nothing to
   reply to. A later date from an out-of-office reply stays. Emails while unread: findings 1 to 3.
3. **Opt-outs.** *Run* with 15 forms of reply around our real rendered email: Gmail (web, mobile, text, wrapped lines), Outlook (desktop, web, iOS), Apple Mail and iPhone, as text and as HTML, a Spanish header,
   and no header at all. Four harmless answers were never opt-outs, not even loose ones. Five requests above the quote were always found. Only the customer's own "reply 'remove me'" under a header that we
   don't know counts as a request. That errs on the safe side. `classifyReply` was not run with a real Gemini.
4. **Hostile text.** *Run:* the slowest of over 100 texts of 100,000 characters took 54 ms for the opt-out words, and the slowest 5 MB of HTML 107 ms. *Read:* a reply can influence only its own class and a
   summary of 500 characters: at worst a wrong task and deal in the customer's own CRM, or their own emails going on. Gemini has no tools and no other data here, and clear opt-out words are decided before it. React escapes the summary, and
   nothing shows the text as HTML. `cutText` removes what Postgres refuses, from the text, subject, sender and summary.
5. **Privacy.** Finding 8. Nothing reads `ColdReply.bodyHtml`, so leaving it empty breaks nothing.
6. **Gemini costs.** Each reply reserves the customer's token limit and spend cap first and records its tokens. At most about 4,000 characters are sent, a stored result isn't paid for twice, and after 5 replies of one person in
   24 hours Gemini isn't asked (*read*). There is no limit per organisation other than the plan and the cap.

## Checks
Typecheck clean and 2,350 tests pass for notification-service. No off-limits file, migration, dependency or secret in the diff. Temporary probes were removed.

## Summary for the human
The change does its main job well: "remove me" above a quoted email is noticed in every mail program tried, and our own unsubscribe footer is never mistaken for a request. It can be merged while cold email is off.
Before cold email is switched on, four things need fixing. While a reply can't be read, the person can still get an email that was already queued, or an outreach email or call.
A reply that is never read doesn't stop some sequences. And many large replies at once could take down the process that also handles live calls. The fixes are small. Erasing and exporting replies (CAL-121) must also
be done before then.

## After the review (main session)
1. and 2. Fixed with a note per unread reply (`lib/unreadReply.ts`) instead of moved dates: cold email and outreach, calls included, check it before they start, and the email senders again with the claim.
3. Fixed: the note of a text that can never be read doesn't end.
4. Fixed: one email at a time, half a second apart; after 5 seconds of waiting, 503. Too many reads no longer make other email wait.
5. Fixed. 6. Fixed. 7. Fixed: the route returns `hasText` instead of the texts.
8. CAL-121 stays a condition for cold email.

## Recheck
Commit bc2cdd4, compared with d31475c. **Verdict:** PASS WITH NOTES. Findings 1 to 5 and 7 are fixed. The fix of finding 6 has a new problem (R1), to be fixed before cold email is switched on.

**R1. Medium, run: a different reply can be dropped as a twin, and its opt-out with it.** `routes/coldEmailInbound.ts:256-270`. The check compares only the send, sender and subject, and nearly every reply has the same
subject. *Run:* the text of "remove me" couldn't be read, the same person then sent a second, friendly reply that could, and when the first was given up it was closed as a duplicate. Nothing was stored for it and its note ended, so
emails go on. The first review proposed this check, and that advice was wrong.
*Fix:* call it a twin only when the Message-ID is the same too. For example, write a second claim row without the text (send, Message-ID, sender, subject) when a reply is stored with its text, and look for that row here. Without a
Message-ID, store the reply. Smallest: remove the check; a reply stored twice does less harm.

**R2. Low, run: between reading and judging, nobody is held.** `routes/coldEmailInbound.ts:312`, `workers/coldReplyWorker.ts:139`. The note ends, or was never made, before the classifier has run. With "stop on reply" off, and
for outreach, an email or call can still go out until then: normally seconds, but hours if the queue is down. This was so before CAL-031.
*Fix:* make the note before the reply is stored, and end it in the classifier after the opt-out has been written.

**R3. Low: a note can outlast a reply that was read.** `routes/coldEmailInbound.ts:184-187,253,312`. It errs on the safe side: the person gets nothing.
- *Run:* a failure right after the reply is stored. The next attempt takes the "already stored" way, which doesn't end the note, so it stays for up to 12 hours.
- *Run:* one event gives up, and then another event of the same email brings the text. The first note stays for good.

*Fix:* end the note in the "already stored" way too, if the reply has a text. For the second case, end the notes of the same Message-ID, or accept it.

**R4. Low, read: nothing in the product ends a note that is for good.** `lib/unreadReply.ts:20`. A person who has read the reply in another way can't let the emails go on, and the page doesn't say that they are stopped. The person is looked at again every
30 minutes. *Fix:* say so in the note on the page. A button can wait.

**R5. Low, read: the rows can't be erased with the organisation.** `lib/unreadReply.ts:17-18`. The address is stored only as a hash, but whoever holds the database can check a known address against it, and nothing in the row names the organisation.
*Fix:* `type` = `inbound.unread:<organizationId>:<hash>`, and add these rows to CAL-121.

**R6. Low, read: one busy sender can crowd out other customers' replies.** `lib/receivedEmail.ts:15-17`. There is one queue for all, about two reads a second. Replies that wait too long are tried again, and at Resend's last attempts are stored without text, which stops those
people for good. Nobody is mailed wrongly. *Fix:* above a number of replies from one person in 24 hours, store without reading.

**The five questions**
1. *While unread:* no cold email or outreach step starts once the note is there (*read*, and the branch's tests). What had been claimed a moment before still goes out, which can't be avoided. An outreach row without an email address can't be matched to a reply.
   Notes left behind: R3 and R4.
2. *The queue:* with 300 requests, slow answers and errors, never two at once, and it worked afterwards (*run*). Each waits 5 seconds at most, so it doesn't keep growing. Resend's part has a time limit; reading the key from the database has none of its own (*read*).
3. *Other readers:* none, and nothing cleans the table. The ids can't collide. `type` has an index and the hash is selective, so the query is cheap. A later clean-up must keep `unread:` rows whose `processedAt` is null.
4. *Twins:* R1.
5. *Organisations:* a closed one gets no note, because it is checked first. A blocked one does, which is right. Erasure and personal data: R5.

Typecheck clean and 2,356 tests pass for notification-service. The frontend wasn't checked again. Temporary probes were removed.

**For the human:** the holes from the first review are closed. One new one must be closed before cold email is switched on: a request to stop can be mistaken for a copy of another reply and thrown away. The rest is small and errs towards not writing to people, except R2.

### After the recheck (main session)
R1. Fixed: the check is gone, so a reply without text is always stored.
R2. Fixed: the note is made before the reply is stored and ends when the reply has been judged and what stops messages is written.
R3. Fixed by R2; a twin event after one that gave up leaves the wait in place, on the safe side.
R4. The page says so. R5. The rows name the organisation; erasing them is added to CAL-121.
R6. After 20 replies of one person in 24 hours the next ones are stored without being read.
