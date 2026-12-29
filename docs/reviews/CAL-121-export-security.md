# CAL-121 part 1 security review: the data export holds everything

**Verdict: PASS WITH NOTES.** No customer gets another customer's data, and no password, key or login token is in the file. Fix finding 1 before merging: it is a small change. The rest can follow.

Branch `cal-121-erase-the-rest`, commit 3d5b6d5, reviewed 2026-12-29 against `origin/main` (e6b70b3).
Checked by reading the code, by running the built export against a throwaway Postgres with a million rows, and by breaking copies of the schema and the export to see if the guard notices. The full test suites were not rerun. No `.env` file was opened.

## What was checked

| Question | Result |
|---|---|
| Is every source limited to the organisation in the token? | Yes, all 46 new ones and the 12 older ones. Those that go through a parent (`digest`, `shadowRun`, `list`, `sequence`, `domain`) always have one, and no code moves a parent to another organisation |
| Shared or global rows | Not exported. Global opt-outs and shared sending domains have no organisation, so they never match. A send through a shared mailbox shows only that mailbox's id |
| Operators' data | Domain notes and credit `metadata` are hidden. The audit log is left out |
| JSON columns | Read where they are written: tool calls, webhook payloads, GoHighLevel events, automations, lead events, coaching evidence. They hold the customer's own data. No key or cost found |
| Secrets | Login tokens, webhook secret, API key hash, invitation hash and Zapier token are left out. Signed unsubscribe links are not (finding 4) |
| Vendor ids | Vapi, Stripe and GoHighLevel ids are in the file. They give no access without our keys |
| Vendors' error texts | The hidden columns stay hidden. `EmailLog.error` is still exported, but the code writes only its own short codes and messages there |
| Reading speed | Good. For a customer with 200,000 list members, 200,000 emails and 60,000 leads and calls, among 1,000,000 rows, the whole file took 11 seconds. A small customer among them took under one second. An index on (organizationId, id) isn't needed now |
| Memory | Not good for large emails (finding 1) |
| A failed or late export | The connection is broken off and the JSON has no end, so it can't be read as complete. One exception: finding 2 |
| Off-limits files, sending rules, spend caps | Not touched |

## Findings

### 1. Medium: one customer's large emails can stop the process that everyone uses
`services/crm-service/src/services/orgExport.ts:12`, `:106`, `:109`

A page holds 50 rows whatever their size. A template or campaign may hold 500,000 characters of HTML and as many of text, and their number isn't limited, so one page can be about 50 MB, held several times over while it is read and written.
*Run, with the memory setting of production (384 MB for Node, 512 MB for the container):*

| 200 templates of the largest size | Page of 50 | Page of 5 |
|---|---|---|
| One export | peak of 661 MB | 312 MB |
| Three exports at once | out of memory, the process stops | works, peak of 512 MB |

These peaks were measured on a Mac, without the rest of the core bundle, so the exact limit in the container will differ. The core bundle also runs campaigns, leads, the CRM and the workers, so all customers would lose them until it restarts. Trying the export again would stop it again.
Before this branch, templates and campaigns weren't in the export.
*Fix:* read templates and campaigns 5 at a time, and allow one export at a time in the process, or two after measuring in the container. Keep a test for the page size of these two.

### 2. Low, partly older: an export that runs during a deletion looks complete
`services/crm-service/src/services/orgExport.ts:203`, `services/crm-service/src/routes/privacy.ts:139`

Nothing checks whether a deletion started after the export did. The rest of the file then holds erased rows, but it ends normally with a count for each kind. The page tells people to wait for the download, but a second admin may not know of it. After part 2, those kinds would be empty with a count of 0.
*Fix:* before the closing brace, read `gdprDeletedAt` again. If it was empty at the start and is set now, throw, so that the download fails.

### 3. Low: the guard misses many new columns, and some new tables
`tests/export-coverage.test.ts:43`, `:63`, `:69`

It does fail for a new table with `organizationId`, and when the webhook secret is no longer hidden. I tried other changes in a copy, and it stayed green for all of these:

- a new column named `signingKey`, `apiKey`, `vendorCostUsd` or `operatorNotes` in an exported table. The list of suspicious words has no "key", "notes" or "cost" on its own;
- a token or cost column in `Organization`, `Lead`, `Campaign` or `Subscription`. Only the new list is checked, but these four are exported whole too;
- an `include` that brings in a whole related row, with its secret;
- a new table that names its organisation differently, or has only a plain `callLogId`.

New columns are exported by default, so one of these would reach customers unnoticed.
*Fix:* keep the list of exported columns of every table in the test, so that each new column needs a decision. Check the older tables too, allow `include` only with `select`, and require every model in the schema to be exported or listed with a reason.

### 4. Low: the plan says link tokens are left out, but sent cold emails contain them
`docs/plans/CAL-121-erase-the-rest.md:9`, `services/crm-service/src/services/orgExport.ts:116`

`coldSends` holds each email as it was sent, with its signed unsubscribe link, which has no end date. Whoever gets the file can opt those people out of this customer's emails, but nothing else. `unsubToken`, which is hidden, isn't used for these links.
*Fix:* replace the link's token in `bodyHtml` when exporting, or say in the plan that sent emails keep their links.

### 5. Low: the text on the data page promises a little too much
`frontend/src/app/(dashboard)/settings/data/data-page-client.tsx:142`

"A JSON copy of your data" now lists only passwords, access keys and the audit log as left out. These are left out too:

- call recordings and the copies at our calling provider, which the same page mentions further down;
- reports about the reputation of numbers and sending domains (the first are shown in the app);
- the phone numbers on the do-not-call list: we keep only a code made from them, so the customer can't read them in the file.

People are told to export before they delete, so they should know this first.
*Fix:* add "It has no call recordings, and do-not-call numbers are in it only as codes."

### 6. Low: other rows with free content are read 250 at a time
`services/crm-service/src/services/orgExport.ts:10`, `:101`, `:112`, `:115`

Lead events, automation runs and cold recipients hold JSON of the customer's choice, but aren't marked `large`. Most requests are limited to 100 KB, so a page stays near 25 MB at worst. That is no danger alone, but adds to finding 1.
*Fix:* mark them `large`.

## Statements in the plan

"46 more than before", "no limit of 100,000 rows", "transcripts are whole" and the two-minute limit of the web server are true. "Every kind of customer data" is true for our own database, with the exceptions in the test. "Link tokens" is not quite true (finding 4).

## Summary for the human

The export is now nearly everything we hold about a customer, and only about that customer. Passwords, keys, our costs and operators' notes stay out. It is fast, also with many rows. The one thing to fix first is memory: a customer with many very large email templates could stop the process that also runs campaigns, leads and the CRM for everyone. Reading those emails in smaller pages solves it. Then the export should fail if a deletion starts meanwhile, the guard should look at every column, and the page should say that call recordings are not in the file.

## After the review (main session)

Not rechecked by the reviewer. All six findings are fixed: designed emails are read five at a time and one export runs at a time in a
process; an export that overlaps the erasing fails; the guard now accounts for every table and lists every exported column; the plan and the
data page say what is and isn't in the file; rows with free JSON are read 50 at a time. Measured again with the built export code and
a stand-in for the database (so without Prisma's own memory): 400 emails of the largest size, a file of 399 MB, peaked at 125 MB. GitHub's customer isolation check failed
once, because it wanted a row in every part of the file and fills only some; the deletion check, which fills every table for two customers,
now looks through the whole file for the other customer's rows, and fails when the filter of the related tables is removed.
