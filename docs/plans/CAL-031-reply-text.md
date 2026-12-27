# CAL-031 — Read what a reply says

**Goal:** Resend's `email.received` event has no text, so "remove me" in a reply isn't noticed. Approved by the owner in
D-021, point 2.

## Checked in Resend's documentation (2026-12-27)
- `GET /emails/receiving/{email_id}` gives `text`, `html` and `headers`; `text` can be null. `html_format=cid` leaves pictures out.
- A webhook is tried 8 times: at once, then after 5 seconds, 5 minutes, 30 minutes, 2, 5, 10 and 10 hours.
- Not documented: whether the text is there when the event arrives, a size limit, the webhook's time limit, and whether a key
  for sending only may read. We ask for a key with full access.

## Behaviour
1. The text is read after the reply is matched to its send and before it is claimed (CAL-041 covers the text). Unmatched mail costs no request.
2. The text part is used; if it is blank, the text of the HTML. At most 5 MB are read and 100,000 characters stored. HTML is no longer stored: nothing shows it.
3. If it can't be read, nothing is stored or claimed, the answer is 503, and Resend tries again. Meanwhile cold
   email and outreach to the person, calls included, wait up to 12 hours, longer than any gap between two attempts.
   Emails are read one at a time.
4. From 17 hours after the first attempt (Resend's last two), or if the mail is too large, the reply is stored without text.
   The sequence page then says that it may be a request to stop, and cold email and outreach to the person stay stopped.
5. The rest is as before: clear opt-out words decide alone, quoted text doesn't count, Gemini is asked within the customer's
   token limit and spend cap, and not after 5 replies of one person in 24 hours.

No migration, no new setting. Cold email stays off.

## Before cold email is switched on
A test with a real Resend account: one plain reply, one with "remove me", one from a phone with our email quoted.
