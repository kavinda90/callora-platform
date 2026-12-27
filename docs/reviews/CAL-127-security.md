# CAL-127 security review: unsubscribe link in marketing campaigns and automations

Branch `cal-127-campaign-unsubscribe`, commit 89b3beb against `cal-128-spend-cap`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged while both features are off. Fix finding 1 before either is switched on.

*Run* means the tests, or cases and changes tried on a temporary copy with the fake database and mail server. *Read* means by reading only.
No real database or vendor was used. Paths are in `services/notification-service/src/`.

## Findings

### 1. Medium: the customer's HTML can hide the link, also by mistake
`workers/emailCampaignWorker.ts:411`, `lib/email.ts:211`. The footer is put after the customer's HTML as it is. *Run* (macOS's HTML converter, not a mail program): after a comment,
`<style>` or `<title>` that was never closed, the footer is gone. It is also gone inside an open `<div style="display:none">` or with a rule such as `div{display:none}`.
The one-click header stays, but not every mail program shows it. Cold email has the same gap (`lib/coldEmailRender.ts:130`), older than this change.
*Fix:* begin `marketingFooter` with `<!-- --></style></title></textarea>`. It closes what was left open. *Run:* the link is back for the
comment, `<style>` and `<title>`, and normal HTML looks the same. Hiding it on purpose with CSS can't be fully prevented in code; that belongs in the terms of use.

### 2. Low: a link opened before the result is saved shows as SENT
`workers/emailCampaignWorker.ts:524`. *Run:* `unsubscribedAt`, the opt-out and the campaign's count are right, but the row's status goes from UNSUBSCRIBED back to SENT. A later
"delivered" or "opened" event does the same (`routes/resendWebhook.ts:155-190`, *read*, older). Only the display is wrong; the person is not mailed again.
*Fix:* show a row with `unsubscribedAt` as unsubscribed, or accept it.

### 3. Low: without a public address, emails go out with a link to localhost
`lib/unsubscribe.ts:8`. *Read:* a missing signing key stops the email, a missing `PUBLIC_GATEWAY_URL` and `APP_URL` does not. The compose files set `APP_URL`, so this needs a
configuration mistake. *Fix:* in production, throw in `unsubscribeFor` when neither is set.

### 4. Low: no test notices when the footer is left out of the batch size
`workers/emailCampaignWorker.ts:411-412`. *Run:* with the two lines swapped, all 261 tests of the three changed files pass. The code is right.
*Fix:* one test with a batch that is only too large with its footers.

## Answers
- **Token.** Signed with HS256, so it can't be made without the key. As a login it is refused before the database is read (*run*); the gateway refuses it too, and the
  OAuth states have another format (*read*). It has no end date, which is right for an unsubscribe link. Whoever gets a forwarded email can unsubscribe that person, nothing more.
- **Merge data.** Escaped, and the footer is added after the tags are filled in, so a contact's data can't change the link (*read*). A customer can add a link of their
  own called "Unsubscribe"; ours stays below it.
- **Address.** The token holds the address the email goes to. Both the opt-out and the check before a send use it in lower case (*read*).
- **Send id.** The row is stored with the id in the token (*run*). Split batches reuse the same emails, and a shortened chunk leaves out the rest. Refused and tried again, the person
  gets a new id; the old email certainly never went out (*read*).
- **What it stops.** Campaigns (*run*), and automations, cold email and outreach email of that customer, which all read the same opt-out list before a send (*read*). Other customers
  are not affected. It does not stop calls, as before.
- **Sizes.** The footer is about 450 bytes and counts towards the batch. The headers don't: about 30 KB for 100 people, on a limit of 4 MB. An email of 1,000,000 characters
  still goes out, plus its footer (*run*).
- **Cold email.** Same subject, HTML, text and headers as before in eight variants (*run*).
- **Nodemailer.** The link arrives whole in header and body, also with a very long or non-ASCII address (*run*).
- **Privacy.** The address can be read in the link by anyone who has it. The proxy's log leaves out the query, and the page after it gets no token (*read*). Acceptable.
- **Replies.** The new footer, quoted without marks, is removed and doesn't count as a request to stop (*run*). With the link in Markdown form it counts as a loose phrase, which only
  matters when Gemini gives no answer; cold email has the same wording.
- **Scanners.** Opening the link unsubscribes at once, so a mail scanner that follows links can do it too. Older than this change, and it errs on the safe side.

## Checks
All 2,405 tests of the service pass, and it typechecks. Six of seven deliberate errors were caught; the other is finding 4. Not tested: that Resend passes the headers on in a batch;
check it with one real email before go-live. No off-limits file, migration, dependency, secret or personal data in the diff. Temporary files were removed.

## Summary for the human
Every campaign and automation email now has a signed link and the one-click header, and using it stops that customer's emails to that person. Nothing was found that lets the link be forged
or used to log in, and cold email is unchanged. It can be merged, as both features are off. Before they are switched on, add the one-line fix of finding 1, because a small mistake in a
customer's HTML can hide the link, and finish the postal address (CAL-140).

## After the review (main session)
1. Fixed for unclosed tags, also in cold and outreach email. Hiding the link on purpose stays possible; the one-click header stays. 2. Accepted: the opt-out, its date and the count are right. 3. and 4. Fixed. Added to CAL-140, before the switch: check the headers in one real batch email.
