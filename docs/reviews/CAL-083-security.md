# CAL-083, security review: encrypting the keys of connected accounts

**Verdict: PASS WITH NOTES.** The keys of connected calendars and GoHighLevel accounts are now encrypted wherever they are saved, and I found no place that still stores, returns, logs or exports them in plain text. Correct the deploy guide (finding 1) before the first deploy of this change. Finding 2 should be fixed or put on the backlog.

Branch `cal-083-encrypt-tokens`, commit 03703ff, reviewed 2026-12-29 against `origin/main` (143f9dc).
Checked by reading the code, and by running `tokens.ts` on made-up values with a right, changed, missing and malformed setting. The suites and the checks on Postgres were not rerun. No `.env` file was opened.

## 1. Where the keys are

| Place | Result |
|---|---|
| Saving | Six writes: connecting (create and update) and renewing, for both kinds. All encrypt. The other updates of these tables don't touch the keys |
| Sending to a vendor | Four places use a stored key: `callWithRefresh` and `refreshAccessToken` in both services. All open it first. An unreadable key is never sent |
| Answers to the browser | The connection routes choose their fields, without the keys. The routes that read the whole row return only vendor lists or the field mapping |
| Data export, admin pages, audit | They don't read these tables. The new audit row holds only a number |
| Logs and error reports | Our own codes, or the error's name and place. Sentry drops the values of variables |
| Bundles and scripts | No other reader or writer. Backups copy the database as it is, so old ones still hold plain keys |

## 2. The encryption

- It uses the existing AES-256-GCM helpers with a new random start value each time. A changed value is refused.
- The error for an unreadable key is one fixed code without any part of the key. The errors for a bad setting name only the setting and a length.
- Accepting plain values is needed for old rows. It gives nobody more access: whoever can write to these columns could already do so before.
- **Not tied to an organisation or row:** acceptable. It protects against someone who gets a copy of the database, which is the aim. Only someone who can already write to the database could move a value to another row, and plain keys had the same weakness. No route lets a customer set these columns. Tying them could come with a `v2` marker, if the encryption key ever gets a way to be replaced.

## 3. Failures

| When | What happens |
|---|---|
| Connecting, setting missing or malformed | Nothing is saved. The customer reads that the connection could not be completed. An existing connection stays as it was |
| Using, setting missing, malformed or changed | An encrypted key isn't sent. Calendar: the times count as free, and a new booking is saved in Callora but not in the calendar. GoHighLevel: syncing fails. The page still says ACTIVE: finding 2 |
| Setting put back | Encrypted connections work again; nothing was overwritten |
| Renewing a key from before, setting missing or malformed | The renewed key can't be saved: finding 3 |

Counting an unreachable calendar as free is not new. New is that it can last without anyone being told.

## 4. The command

- **Races:** safe. A row is changed only if it still holds the keys that were read, so a renewal isn't overwritten. The new app encrypts a row it renews itself.
- **Transaction:** all rows and the audit row, or none. Repeating it does nothing to encrypted rows.
- **Output:** a number, or an error's name and code. No key, customer or address.
- **platform-service:** acceptable. The other set-up commands are there, `edge` has the setting and the same database access, and no route was added. Working across all organisations is the purpose here.

## 5. Settings

All three bundles get `SECRETS_ENCRYPTION_KEY` in both `docker-compose.compact.yml` (lines 82, 129, 176) and `docker-compose.tiny.yml` (lines 68, 107, 144), and Compose stops if it is empty. It doesn't check the form.

The change to `docker-compose.yml` is harmless: development only, and empty when not set. Without it, development starts as before, but connecting an account now fails.

## Findings

**1. Medium: the guide warns too late about going back.** `docs/ops/DEPLOY_PROD.md:150` and `:323-328`
It says not to go back to an older version after the command. But the new version encrypts every key it saves or renews from the moment it runs, also without the command. The "Roll back" section has no warning at all.
*What goes wrong:* a deploy is rolled back after a few hours. The older version sends the encrypted text to the vendor as if it were the key, is refused, and marks the connection as ERROR. Going forward again doesn't repair that; the customer has to connect again.
*Fix:* say that it holds from the deploy on, for every connection made or renewed since, and repeat it under "Roll back".

**2. Medium: a connection with an unreadable key keeps saying ACTIVE.** `services/calling-service/src/services/calendarSync.ts:252`, `services/crm-service/src/services/ghlClient.ts:174`
The key is opened before anything else, so the code that marks a refused connection as ERROR, with "connect it again", is never reached.
*What goes wrong:* after `SECRETS_ENCRYPTION_KEY` changes, the customer sees a green ACTIVE while the AI offers times that are taken in their calendar. The guide says that customers must connect again, but nothing tells them. For GoHighLevel's lists the server's log shows only an error without our code.
*Fix:* when the setting itself is valid but the key can't be opened, mark the connection ERROR with the existing text. Don't do that for a missing or malformed setting, which can be put right. Until then, the guide should say that the operator has to tell these customers.

**3. Low: a malformed setting can lose an old connection.** `calendarSync.ts:210`, `ghlClient.ts:146`
A plain key from before can be used without the setting. The vendor then gives a new key, and only after that the encryption fails.
*What goes wrong:* a value of the wrong length passes Compose's check. Where the vendor accepts a renewal key only once, as GoHighLevel does, the stored one no longer works and the customer has to connect again.
*Fix:* check that encrypting works before asking the vendor, or refuse to start with a malformed setting.

**4. Low: the guide is incomplete.** `docs/ops/DEPLOY_PROD.md:146-151`
- After a change of the setting, GoHighLevel stops syncing too; only calendars are named.
- Backups from before the command still hold plain keys. That is only in the plan. After restoring one, the command must be run again.
- The backup of the setting shouldn't be kept with the database backups, or the encryption protects nothing there.

The command, its path and the order (deploy first, then the command) are right.

**5. Low: old comments.** `shared/src/prisma/schema.prisma:1572` and `:1857-1858`
They say that the keys are encrypted "in prod" by another layer, and stored as they are in development. That was never true and now misleads. Point to `tokens.ts` instead.

**6. Low: the command and a deletion can block each other.** `services/platform-service/src/seed/encryptTokens.ts:31-39`, `services/crm-service/src/services/orgDeletion.ts:330-331`
The command changes calendars first and GoHighLevel second; the deletion of an organisation does it the other way round. If both work on the same customer's rows at that moment, Postgres stops one of them. Nothing is half done, and the command can be repeated.
*Fix:* do GoHighLevel first in the command.

## Summary

This change does what it promises: a copy of the database made after the command no longer gives access to customers' calendars or GoHighLevel accounts. No off-limits file, login check, call rule or spending limit was changed. Before the deploy, correct the guide: going back to an older version breaks connections from the deploy on, not only after the command. The other point worth fixing soon is that a customer isn't told when their connection can't be read any more. The rest is small.

## After the review (main session)

Not rechecked by the reviewer.

- **1 and 4, fixed** in the guide, also under "Roll back".
- **2, fixed:** a key that can't be opened with a valid setting sets the connection to ERROR and asks the customer to connect again.
  A missing or malformed setting changes nothing.
- **3, fixed:** encrypting is tried before the vendor is asked for new keys.
- **5:** with the next schema change.
- **6, fixed:** the command changes GoHighLevel's table first.
