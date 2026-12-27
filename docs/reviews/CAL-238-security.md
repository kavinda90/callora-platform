# CAL-238 security review: a lead's website is read from public addresses only

Branch `cal-194-lead-search`, commit efd4d89 against `origin/main` (also CAL-194 and CAL-196). Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. The branch adds no weakness and closes one.

*Run* means the services' tests, own tests against local servers, or the tests in a temporary copy with single lines broken. *Read* means by reading only. No vendor and no database were used.

## Findings

### 1. Low, new: three changes that no test holds
Each was undone in the copy, and all 219 tests still passed (*run*):
- the `isFailure` option of the Places breaker (`services/lead-service/src/services/places.ts:36-39`); only the general breaker is tested;
- the caught error of a failed count (`services/lead-service/src/routes/internal.ts:276-281`);
- `agent: false` in `services/lead-service/src/lib/publicPage.ts:36`.

*Fix:* a test for each.

### 2. Low, new: a wrong key of ours may no longer stop the searches
`services/lead-service/src/services/places.ts:38`: as far as we know, Google also answers 400 for an invalid key. The breaker then stays closed, and every search still reserves its 5 cents before it fails. *Read*; not checked with Google.
*Fix:* count a 400 whose reason is `API_KEY_INVALID` as a failure.

## Answers
- **Internal addresses.** Refused in every form tried: other ways to write an IPv4 address, IPv6 including mapped and translated ones, internal names, a final dot (*run*). One lookup is both checked and connected to, so a changing DNS answer doesn't help. Redirects take the same path. No proxy variable is used (*run*) and no connection is reused (*read*).
- **Limits.** One time limit covers DNS, headers, body and all redirects; the size limit holds. No socket stayed open and no rejection was unhandled (*run*).
- **Webhooks.** The checks moved without a change and the sender is the same line by line, except for the name of one error class, which isn't stored (*read*). All 300 crm-service tests pass (*run*).
- **Quota.** A lead stays uncounted only if the database refuses the write. A member can't cause that by a limit, because counting checks none, and one search adds a limited number (*read*).
- **Breaker.** A 400 while it tries again leaves it half open: searches go on, and the next real failure opens it (*read*).
- **Logs.** The organisation and a code only (*run*).

## Checks
lead-service (219), crm-service (300) and the guard for blocked organisations (24) pass; both services typecheck (*run*). No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
A lead's website can no longer lead our server to an internal address, and customers' webhooks work as before. The two notes are small: three missing tests, and a wrong Google key that may be noticed later than before. Points older than the branch were reported separately.

## After the review (main session)
Not rechecked by the reviewer.
- **1.** Each of the three has a test.
- **2.** A 400 with the reason `API_KEY_INVALID` counts as a failure again.
- **Older points**, fixed here too: a page is read tag by tag in a time that grows with its length only (`lib/pageMeta.ts`), one organisation has at most three lookups by hand at once, and the title of a prospect's website is a short quote in the call's instructions, named as such (`campaign-service/src/lib/prospectContext.ts`).

## Second look
Commit 090065d9, security-reviewer, 2026-12-27. **Verdict:** PASS WITH NOTES.

- **Findings 1 and 2** are fixed. Undoing each of the three changes, or the rule for a wrong key, now fails a test (*run*).
- **Reading the page.** 3,700 made-up pages of 256,000 bytes took at most about 10 ms each, and notes of 9 MB at most about 0.2 s (*run*).
- **Lookups.** At most three per organisation and process. The place is freed after an error too, and nothing waits between the check and the count (*read*; limit and release also *run*).
- **Title in the call.** It can't close its quote with a double quote or start a new line (*read*, tests *run*). Marking text as a quote lowers the risk that a model follows it, but doesn't remove it.
- **Low, older:** `services/lead-service/src/lib/pageMeta.ts:18` can cut a character such as an emoji in half (*run*). The database probably refuses such text, so that lead's result isn't saved (*read*). *Fix:* drop a half character at the end, as `publicPost.ts` does; the same in `services/campaign-service/src/lib/prospectContext.ts:20`.

After the second look: neither cut leaves half an emoji any more, with a test for each (main session).
