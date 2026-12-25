# CAL-119 — security review

Branch `cal-119-sender-domain` vs `origin/main` (15bb6fe). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-119-sender-domain.md`. Origin: `docs/reviews/CAL-103-security.md` finding 2.

**Verdict:** PASS WITH NOTES

I found no path by which organisation A can send from B's domain or from a shared domain it wasn't given. Findings 1 to 4 come from this change, are Low and don't block the merge.
Findings 5 to 10 are older. **5 and 6 should be fixed before or with CAL-037**: with 5, by the types of the installed Resend SDK, no customer can get a domain verified, so no campaign could be sent; with 6, campaigns go out with no unsubscribe link.

## Verified by running
The real routers, worker and Resend SDK (6.12.2), with the in-memory database from `tests/_helpers/tenantDb.ts`, a stand-in for Resend's HTTP API and for SMTP, and fake keys. Nothing left the machine. No Postgres or Redis was used.

| Check | Result |
|---|---|
| Resume of A's paused campaign with a stored sender at B's domain | The route answers 200 and `SENDING`. The worker sets `FAILED`: nothing sent, metered, queued or stored in `EmailSend` |
| Test send of a campaign with B's address as sender and reply-to | Sent from our own fixed address. Neither of the campaign's addresses is used |
| PATCH with `status` and `organizationId` in the body | Both ignored |
| 27 odd addresses (Unicode, punycode, trailing dots, quotes, comments, lists, null, `%` and `!` routing) | Every accepted one is read by nodemailer's parser as one address at `a.test` |
| 200,000 random names made of separators, quotes, encoded words, line breaks and lookalikes, through `formatFrom` and that parser | Always exactly one address, the right one |
| Domains: verify B's domain; register B's, B's in capitals, or a shared one | 404; 409 each |
| An active domain whose DNS check then fails | `VERIFYING`, so it can't send |
| Worker job for A's campaign carrying B's `organizationId` | Not refused: see finding 9 |
| The service's test suite with one protection removed at a time (in memory, no files changed) | 839 pass unchanged. Removing any campaign check fails 1 to 16 tests. Removing `formatFrom` from either cold-email worker fails none: see finding 4 |

## Answers to the plan's questions
**Every sending path.**

| Path | Sender | Safe? |
|---|---|---|
| Create, edit | Must be at a domain the organisation registered | Yes |
| Send, schedule | Must also be `WARMING` or `ACTIVE` | Yes |
| Resume, dispatch, each batch | Checked by the worker on the same row it sends from, so an edit in between can't slip through | Yes. The worker check alone is enough for resume; a route check would only give a clearer answer |
| Automations, templates, test sends, `/internal/send-email` | Our fixed address (`lib/email.ts:4-7`). The caller can't set it | Yes |
| Cold email, outreach | Chosen by `lib/senderPool.ts`: own domains, then shared ones, never another customer's. Shared ones are intended here | Yes. The kept sender (`:97-109`) isn't checked against the organisation, but only the worker writes it |

**Address parsing.** The domain must be plain ASCII and equal the registered text, so Unicode, trailing dots and subdomains fail. A punycode domain passes only if the organisation registered it. `ownsSenderAddress` alone would accept a few odd characters before the `@` (null, zero-width, `＠`), but the routes' email check refuses them and they don't change the domain. I could not test Resend's own parser.

**Domain ownership.** A row gets its `organizationId` from the login, and a domain can exist only once. `WARMING` needs Resend to report the domain verified, which needs control of its DNS. Two exceptions: an admin can set any status (`routes/coldEmailAdmin.ts:219-243`), and CAL-042 moves a domain from `COOLDOWN` to `WARMING` without a DNS check.
Nothing checks DNS again unless someone presses verify, so a customer who loses a domain keeps `ACTIVE` here. Resend's own check is then the only barrier, and I could not test it.

**`replyTo`.** It doesn't matter for this item. It doesn't affect SPF or DKIM, replying elsewhere is normal, and it isn't even sent today (finding 8).

**Failing before metering.** Confirmed for dispatch and batch: no charge, no send, no `EmailSend` row. If the domain lookup itself fails, the job throws before metering. Batches already sent stay charged, which is right.

## Findings from this change
**1. Low: a temporary pause of a domain ends its campaigns for good.** `services/notification-service/src/workers/emailCampaignWorker.ts:81`. A domain goes to `COOLDOWN` for a while by itself after bounces, and the next batch then marks the campaign `FAILED`. *Run:* send and resume both answer 409 afterwards.
The customer has to make a new campaign, which mails the first recipients again. *Run:* a late batch also turns a finished `SENT` campaign into `FAILED`.
Fix: set `PAUSED` when the organisation owns the domain but it isn't ready, `FAILED` only when it doesn't own it, and change only campaigns that are `SENDING`.

**2. Low: the customer sees a code, not the explanation.** `services/notification-service/src/routes/emailMarketing.ts:75-82` puts the help in `message`, but `frontend/src/lib/api.ts:98` shows only `error`, so the wizard says "from_domain_not_registered". The plan says the message tells them where to add a domain. *Read.* Fix: show `message` when there is one.

**3. Low: a name can still look like another address.** `services/notification-service/src/lib/senderAddress.ts:40`. *Run:* `=?utf-8?q?B_=3Cx=40b.test=3E?=` passes unchanged, and a mail program would show it as `B <x@b.test>`. Text-direction marks, zero-width characters, `＜＠＞` and the line break U+0085 pass too, and `billing@b.test` is allowed as a quoted name.
The real address stays A's, so SPF and DKIM don't vouch for B, but many phones show only the name. Fix: normalise with NFKC, remove `\p{C}`, and refuse `=?` and `@` in names. The plan and the function's comment claim more than the code does.

**4. Low: the cold-email half has no test.** `src/workers/coldSendWorker.ts:310` and `coldSendAdhoc.ts:264`. *Run:* putting the old header code back in either file leaves all 839 tests green. Fix: one test per worker with an address in the name. The tests also don't cover resume or a job with the wrong organisation.

## Older findings, with suggested backlog entries
**5. Medium, before or with CAL-037: domain verification can't succeed.** `services/notification-service/src/routes/coldEmailDomains.ts:154-182`, same in `routes/coldEmailAdmin.ts:162-192`. There are two faults.
The code reads `status` and `records` from the verify call, but the installed SDK's types say that call returns only an ID (`VerifyDomainsResponseSuccess`). And only `PENDING_DNS` can become `WARMING`. *Run:* an ID-only reply gives `VERIFYING`, and a full "verified" reply after that still gives `VERIFYING`.
Pressing verify on a working domain also takes it out of use. Only an admin can repair it. This fails safe, but campaigns now depend on it.
Entry: "Domain verification: read the domain from Resend after asking it to verify, let `VERIFYING` become `WARMING`, and check active domains daily. Do with CAL-042. bug, backend-dev."

**6. High once CAL-037 is fixed (legal, CASL and CAN-SPAM): marketing campaigns have no way to unsubscribe.** `src/workers/emailCampaignWorker.ts:221-227`. *Run:* the request to Resend holds only from, to, subject and HTML. There is no `List-Unsubscribe` header or footer, and no merge tag for a link (`src/lib/mergeTags.ts`). Cold email has both.
Entry: "Add the signed unsubscribe link, header and postal address to marketing campaigns. Blocks CAL-037. compliance, backend-dev."

**7. Medium: campaigns skip the spend cap and the domain's daily limit.** `src/workers/emailCampaignWorker.ts:152` checks only the monthly quota (CLAUDE.md rule 4). A new domain limited to 20 cold emails a day can send a whole list, and all customers share one Resend account's reputation. *Read.*
Entry: "Check the spend cap and count campaign mail against the domain's daily limit. Before go-live. security, backend-dev."

**8. Low: a campaign's reply-to is never sent.** `src/workers/emailCampaignWorker.ts:226` sets `reply_to`, but the SDK reads `replyTo`. *Run:* it is missing from the request. When fixing it, refuse our own reply addresses with `isReservedReplyAddress`, as cold email does. Otherwise a customer who has seen one of B's reply addresses could have replies filed under B's sequence.
Entry: "Send the campaign reply-to, and refuse reserved addresses. bug, backend-dev."

**9. Low: the worker trusts the organisation in the job.** `src/workers/emailCampaignWorker.ts:89,141` look the campaign up by ID alone. *Run:* a job for A's campaign with B's `organizationId`, and a stored link to B's list, sent A's content to B's recipient, charged B and stored the row under B. The sender was still A's own.
A customer can't cause this: only our routes write jobs, with the organisation from the login. Entry: "Look up campaigns by ID and organisation in the campaign worker. security, backend-dev."

**10. Low, Medium at go-live: domain names can be blocked or taken from us.** `src/routes/coldEmailDomains.ts:33-37,69-74`. *Run:* A could register `callora.io` and `mail.callora.ai`. The list of our own domains is matched exactly and lacks `callora.io`, which `secretCatalog.ts:45` gives as the example sender. DNS control is still needed to send.
Anyone can also register a domain they don't own; the real owner then gets 409, and customers have no way to delete a domain. Since this change that also stops the owner's marketing. A deleted organisation's domains stay registered (CAL-070 plan, "retire tenant domains").
Entry: "Block our domains and their subdomains, release unverified domains after some days, and let customers delete one. security, backend-dev."

Also seen: a scheduled campaign never starts, because the worker skips every status except `SENDING` (*run*). Add it to CAL-037.

## Not checked
- Anything at Resend: how it parses From, whether it stops sending when DNS records go, what it answers when a domain already exists in the account, and the real verify reply.
- Real Postgres, Redis or BullMQ workers, or concurrent requests. I ran only BullMQ's job ID check: it still refuses `dispatch:<id>` and the resume ID, so campaigns stay off.
- The cold-email and outreach senders end to end. I read them and ran `formatFrom`.
- The build and the other services' tests.

## Summary for the human
The change does its job: a customer can only send a marketing campaign from a domain that they registered and that is marked verified, and the check runs again before every batch. It is safe to merge. Don't switch campaigns on (CAL-037) until two older problems are fixed. By the Resend library's own description, our verify button can never mark a domain as verified, so nobody could send, and
campaigns carry no unsubscribe link, which the law requires. Smaller points are a pause that ends a campaign permanently, an error code shown instead of the help text, and sender names that can still look like someone else's address.

## After the review (main session)
- **1:** fixed. An owned domain that isn't ready gives `PAUSED`, and only a `SENDING` campaign is changed. Resuming queues the whole list again, so each batch now leaves out anyone already mailed.
- **2:** fixed. The four campaign actions return the API's text, because Next.js hides thrown messages in production.
- **3:** fixed in `formatFrom`: `@`, lookalike characters, encoded words, control, invisible and text-direction characters are removed.
- **4, 9:** fixed, with tests for both cold-email workers, resume, and a job that names another organisation.
- **5, 6, 7, 8, 10:** filed as CAL-126 to CAL-130; the scheduled-campaign fault is noted on CAL-037.

## Re-review
Changes `15bb6fe..7f1ce16`. Reviewer: security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES. Findings 1 to 4 and 9 are fixed. The two new findings are Low and don't block the merge.

**11. Low: a campaign can stay `SENDING` for ever.** `services/notification-service/src/workers/emailCampaignWorker.ts:172` with `:313-321`. If a batch stores its `EmailSend` rows but stops before `totalSent` is raised (`:306-309`), its retry now finds everyone mailed and only calls `finishIfDone`, which sees too low a count.
*Run:* the campaign stayed `SENDING` at 0 of 1, also after pause and resume. Nobody is mailed or charged twice. Before, the retry mailed them again and finished.

**12. Low: a resumed campaign can be marked `SENT` before its last batch.** Same file, `:144-147` and `:313-321`. `totalSent` still counts people mailed earlier who have since unsubscribed or bounced, but the new `totalRecipients` doesn't.
*Run:* with two such people, it became `SENT` with two still to mail. The last batch normally still goes out, but when the domain went into `COOLDOWN` first, those two were dropped and the campaign can't be resumed. Finishing early is older; dropping them without any sign is new, because a late batch no longer changes the status.
Fix for both: work out "done" from the `EmailSend` rows, as no current recipient left without one, instead of from the counters.

**Other answers**
- **Charging:** only people not yet mailed are charged. *Run:* with one mailed and one new, one was charged and sent.
- **Mailing twice:** I found no new way. Two jobs for the same people at the same moment still mail and charge twice (*run*), for example after a quick pause and resume. The old code did that too; CAL-081 covers it.
- **Wrong organisation in a job:** ignored by dispatch and batch (the new tests cover both).
- **`formatFrom`:** my earlier bypasses are closed. 300,000 random names gave no second address, no `@`, no line break and no start of an encoded word. Blank-looking letters (U+3164, U+2800) and names such as `billing b.test` or `x(at)b.test` still pass; they hold no address, so I don't count them as a finding.
- **`explanation`:** on the four campaign actions it can only be our two sender texts, "Cannot edit a ... campaign", or the validator's text for a wrong field. Database and other internal errors are sent in `error`, which isn't returned this way. I found no vendor text.
- **Dead session:** the redirect is thrown before `ApiError` is created, and `explained` passes on everything that isn't an `ApiError`, so it still works. All callers of the four actions check for the explanation.

*Run:* the notification-service tests (853 pass) and my own probes with the same stand-ins as before. *Read only:* the frontend, as its packages aren't installed in this worktree. Not checked: real Postgres, Redis or Resend.

## After the re-review (main session)
- **11, 12:** fixed as suggested. A campaign is finished when its stored sends reach the number of recipients, and a resumed one counts those already mailed in that number. Both have a test.
