# CAL-083: encrypt the keys of connected accounts

**Problem.** The keys that let Callora into a customer's Google or Outlook calendar, or GoHighLevel, are stored as plain text. Whoever
gets a copy of the database, such as a backup, could use them.

## What changes

- `shared/src/secrets/tokens.ts`: `sealToken` and `openToken`, with the encryption that already protects vendor keys (AES-256-GCM,
  `SECRETS_ENCRYPTION_KEY`). A stored value starts with `enc:v1:`, so a plain one from before is still recognised and used.
- `calling-service` (`callConfig.ts`, `calendarSync.ts`) and `crm-service` (`ghlPublic.ts`, `ghlClient.ts`) encrypt before every save and
  open a key only to send it to its vendor.
- `platform-service/src/seed/encryptTokens.ts` encrypts existing rows once. It skips a row that was renewed meanwhile, and can be repeated.
- A key that can't be read is never sent; the log says `connection_key_unreadable`, without any part of it.
- `docker-compose.yml`: the three development services get `SECRETS_ENCRYPTION_KEY`. Production already has it in all bundles.

No migration: both columns are text. No change to pages or routes.

## Not in this change

- Changing the encryption key without connecting again (needs two keys at once).
- Old backups keep the plain keys until they expire.
