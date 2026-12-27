# CAL-063: lists that show every row once (with CAL-135 and CAL-020)

## Problem
Sixteen lists page by a cursor. Fifteen of them had one or both of these faults:
- They ordered by date alone, so rows saved in the same millisecond, as an import does, could be skipped or repeated.
- They positioned on the cursor row without checking that it belonged to the caller. Nothing of another customer was shown.

## Change
`shared/src/page.ts`: `readPage` reads one page, newest first, with the id as tiebreaker.
- `scope` says whose rows these are; it applies to the cursor too. A cursor outside it gives an empty page, as an unknown one does. An empty value in the scope is an error, because Prisma reads it as "any". A list of everyone's rows has to say `"everyone"`.
- `filter` is what the caller chose to see. The list goes on after a row that no longer matches it, or that was deleted (marked) since.
- `pageQuery` reads `cursor` and `limit`: a whole number from 1 to 200, else 50. The answers keep their shape (`items`, `nextCursor`).

All sixteen lists use it; `tests/list-pages.test.ts` fails when a route pages by itself again. The two operator lists (audit log, emails) say `"everyone"`.

A limit out of range used to be refused by some email lists with an error 500 and is now rounded into range.

## CAL-135
`PATCH /api/me/business-profile` takes the same guard as number setup: admins only, and not while the account is overdue, suspended, cancelled or being deleted. Two other ways to change what the assistant says get the same rule: `PATCH /api/settings/ai-caller`, which the settings page uses, and the prompt variants (`/api/call-config/prompts`). The settings page shows members the values without letting them save.

## CAL-020
Nothing left to build: the links are stored hashed, used once inside a transaction, and a reset cancels the others (`routes/auth.ts`, `passwordReset.test.ts`).

## Checks
Unit tests with rows of one millisecond, and once on real Postgres: 1,800 numbers in three milliseconds, each listed once at 50 and 200 a page; another customer's cursor; a contact deleted between two pages; every model with its date.

## Deploy
All three bundles. No migration.
