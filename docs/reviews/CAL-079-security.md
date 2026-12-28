# CAL-079 security review: the key access log writes one row at a time

**Verdict: PASS WITH NOTES**

Branch `cal-079-key-log`, commit 0f54f57, reviewed 2026-12-27 against `origin/main`.
*Run* = tried in a throwaway copy with a stand-in for the database. *Read* = by reading only.

The log can't delay or break the reading of a key, and it no longer uses more than one database connection. Nothing has to be fixed before the merge.

## Findings

### 1. Low: a write that hangs stops the whole log without a word
`shared/src/secrets/audit.ts`, `writeWaiting` (*Run*)

After a write that never ends, the next rows wait and nothing is counted or logged until 200 are waiting. A process reads few different keys, and each one adds a row at most every 10 minutes, so that can take
hours. Before, only the row that hung was missing. It is the price of using one connection, and a right choice, but nobody would see it. *Fix:* when a write takes longer than a minute, count it and log it
once, without starting a second write.

### 2. Low: rows that still wait at a shutdown are lost and not counted
`shared/src/secrets/audit.ts`, `shared/src/shutdown.ts` (*Read*)

Nothing waits for the log when a process ends. That was so before for rows being written. New is that rows which haven't been started are lost too. Normally that is a few rows within milliseconds;
after a hang it can be up to 200. *Fix (optional):* on shutdown, wait up to two seconds for the queue and log how many rows are left.

## The questions

- **Can a read be delayed or fail?** No. The read only adds to a list and doesn't wait for the write. An error thrown at once by the database client is caught as well (*Run*).
- **Can a row be lost without being counted?** A failed write and a full queue are both counted and tried again at the next read (*Run*). Only a shutdown (finding 2) loses rows without counting; rows behind
  a hanging write are late, not lost.
- **Can the queue get stuck after an error?** No. It goes on with the next row after a rejected write and after an error thrown at once (*Run*). There is no moment in which a new row is added but no
  one writes it, because the end of the list and the release happen in one step (*Read*). Only a write that never ends blocks it (finding 1).
- **Can a value or an exception text get out?** No. The row holds the service, the key's name, the backend, the time and a fixed code. The log line holds the error's name and a Prisma code of a fixed form. The new
  error has a fixed name and no text (*Read*). Logging the text instead makes five tests fail (*Run*).
- **Time of the read:** it now comes from the app server's clock at the time of the read. That is right for rows that waited (*Read*).
- **The steady clock:** a server clock that goes back no longer stops rows or log lines. With the old clock the new test fails (*Run*).

## Tests run

The test file passes (76 tests). 11 mistakes in the queue, the counting, the time and the log line: all caught.

## Summary for Kavinda

Each use of a vendor key is noted in a log. This change makes sure that a blocked log can't use up the database connections that customers need. It works, and no key or error text can end up in the log. It can
be merged. A log that hangs should later report itself, because today nobody would notice for some time.

## After the review (main session)

Not rechecked by the reviewer.

- **1:** fixed. A write that is stuck is counted and logged every minute, and no second one is started.
- **2:** left. The rows only say which service read which key, and the next start records the same reads again.
