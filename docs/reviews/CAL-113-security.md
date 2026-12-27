# CAL-113 security review: vendors' error text

Branch `cal-113-calendar-errors`, commit 225e468 against `origin/main` (ac459f3). Reviewer: security-reviewer, 2026-12-26.
No separate plan: the backlog row and the commit describe it.

**Verdict:** PASS WITH NOTES. Nothing blocks merging. Findings 1 and 2 are small and best fixed in this branch.

*Run* means the real functions with a fake database and vendor. *Read* means by reading only.

## Findings

### 1. Low: a caller still logs the database's text
`services/calling-service/src/services/callTools.ts:174-179`. *Read:* `listBusyForOrg` catches errors per calendar, but its first query
(`calendarSync.ts:228`) is outside that. If it fails, the caller logs the whole message, and the database client's messages can quote the query and its
values. The line is older than this branch, but it's the one path from these files that the goal misses.
*Fix:* log `errorCode(err)`, which is already exported. The same for `:381` (our own crm-service), for consistency.

### 2. Low: a failure that isn't the vendor's leaves no trace of its cause
`services/crm-service/src/services/ghlSync.ts:136,224,294,398,462,593,671`; `services/campaign-service/src/workers/coachingDigestWorker.ts:111`.
*Run* for the contact import: a database error stores `request_failed` and logs nothing. *Read:* the other places are the same (the coaching email stores
`email_failed`). A database error, a lost connection and a bug of our own now look alike. Before, the stored text told them apart.
*Fix:* call `reportError("job", "<service>", err)` in those catches. It gives the name, code and place, never the text.

### 3. Low: "Disconnect it" throws away the customer's GoHighLevel settings
`services/crm-service/src/services/ghlClient.ts:112`. *Read:* disconnecting deletes the connection with its field and stage mapping, default pipeline and
calendar, and sync switches (`routes/ghl.ts`, `DELETE /connection`). Connecting again without that keeps them, but the page only offers
"Connect" when there's no connection (`GhlConnectionCard.tsx:72`). So the sentence is right about what the page allows, but doesn't warn.
*Fix now:* add "You'll need to set up the field mapping again." Better, later: a "Connect again" button when the status is ERROR.
For Google and Outlook, "Connect" is always there and works without disconnecting, so "Connect it again" is enough.

### 4. Low: the sentence also appears when the vendor is only down
`calendarSync.ts:195-202`, `ghlClient.ts:130-137`. *Run:* a single 503 during the token refresh sets ERROR and tells the customer GoHighLevel no longer
lets us in; the next good refresh clears it. *Read:* that status is older than this branch. Sync and bookings skip a connection in ERROR. For GoHighLevel,
opening the integration page can revive it; for the calendars nothing does, so there reconnecting really is needed. If our own client secret is wrong,
reconnecting fails too; only the new log line, with the status, shows that.
*Fix:* set ERROR only for 400 and 401; for others, log and return null. This can be its own backlog item.

### 5. Low: text stored earlier stays, and is still shown
*Read:* nothing clears old values in the connections, bookings, sync events, cold sends and coaching digests. A connection's goes at the next good
refresh; the others stay. Callora isn't live, so this concerns test data at most.
*Fix:* clear those columns once before go-live, or note in CAL-221 that no real data exists.

### 6. Low, older than this branch: other CRM routes return the database's text
`services/crm-service/src/routes/contacts.ts`, `deals.ts`, `notes.ts`, `tasks.ts` (for example `deals.ts:102`). *Read:* each catch answers with
`err.message`. It's outside this item's goal, and I found no backlog row for it. CAL-221 doesn't name it.
*Fix:* add it to CAL-221, or remove the catches so that the crash guard answers.

## Answers

1. **Does text still get out?** Not from the seven files. The OAuth callbacks log only the leading code and answer with fixed sentences; `book_meeting` logs only
   the error's name; the crash guard and Sentry's reports use name, code and place. Finding 1 is the exception among the callers.
   **`errorCode()`:** it takes one word of up to 64 letters, digits or underscores, optionally with a status. *Read:* no vendor's answer becomes an
   error's message in these files any more, and parser, network and database messages contain spaces. A one-word message from a library would pass, but
   I found none that holds private data. An email address, a phone number with "+" or a token with dots or dashes doesn't match.
2. **Does anything depend on the old texts?** No. The pages only display them; the one comparison (`ai_limit_reached`) is another feature. Whether a cold email
   is tried again is decided by the error's name and status (`emailClaim.ts:191`), not by its text.
3. **The sentence:** correct for what the pages offer; see 3 and 4.
4. **For the operator:** a vendor's refusal keeps the action and status, and a refused refresh is now logged with the connection's id. Lost is the vendor's
   reason: Google's 403 can mean a missing permission or a limit. CAL-221 plans a fixed list of reasons. See 2 for the other failures.

Off-limits files: none changed. No migrations, dependencies, secrets or changes to tenant scoping, compliance or webhooks' signatures.
*Run:* all tests of the four services pass (calling 1,089, crm 299, notification 2,227, campaign 438), and they typecheck.
No test covers the coaching email's new codes or what `ghlSync.ts` stores.

## Summary

The vendors' error text is gone from the database, the pages and the logs in the files this branch set out to fix, and nothing relied on it. One caller can still log
a database error's text, and a failure inside our own code now leaves too little to find it by; both are fixes of a few lines. The rest is about what the
customer is told when a connection breaks, and older places that can go into CAL-221.

## After the review (main session)
1. Fixed in both places of `callTools.ts`.
2. Fixed: those catches call `reportError`.
3. The sentence says that the field mapping has to be set up again; the button is in CAL-221.
4. Fixed: only a 400 or 401 while renewing the token marks the connection as `ERROR`.
5. and 6. are in CAL-221.
