# CAL-281, first part, security review: adding contacts and notes

**Verdict: PASS WITH NOTES.** It can be merged. No finding is worse than low, and I found no way to read, change or delete another customer's contact.

Branch `cal-281-contact-forms`, commit 62a07a4, reviewed 2026-12-29 against `origin/main`.
Checked by reading the code, running the phone and email rules on made-up values, and timing hand-written versions of two queries on a temporary Postgres. The suites and the checks on Postgres were not rerun. The frontend was only read. No `.env` file was used.

## 1. The routes

| Question | Result |
|---|---|
| Another customer's data | Not reachable. Every query is limited to the organisation of the signed-in user, also the new search for a known number |
| Extra fields in the body | Dropped. Only the name, address, email and (when adding) phone are used, so organisation, owner, tags and the GoHighLevel id can't be set |
| Types and lengths | Checked: name 200, address 500, email 254, phone 64 characters. Very long input is refused in under 1 ms |
| Does an answer give another customer away? | No. "You already have a contact" looks only at the customer's own contacts, and the unique rule in the database is per customer. A foreign and a missing contact both get the same 404 |

## 2. The changed answers

- **Callers:** only the contact pages and the deal form use these routes, and they fit the new answers. GoHighLevel sync and cold replies write to the database directly. The public API has no route that writes contacts.
- **"Has deals":** right. Of the seven links to a contact in the database, only the one from deals stops a deletion; the others are emptied. A deal can be deleted on its page. Deals are only hidden, not removed, when the whole organisation is deleted.
- **One exception:** a deal of another organisation, linked before CAL-103, would also stop the deletion, and the customer couldn't see it. Such links can't be made any more, and there are no customers yet.

## 3. Comparing phone numbers

- **Same number, other form:** found, as intended.
- **Different numbers:** possible, but very rare: finding 6. Both always belong to the same customer. Nothing is called, blocked or merged because of it.
- **Speed:** there are at most 13 forms. The search for a known contact uses the index (under 0.1 ms with 300,000 contacts). The search for leads reads the whole table, as before, and takes as long as with one form (40 ms with 500,000 leads). The index is already in CAL-280.

## 4. Contacts that are already stored

A contact without a number, or with one in another form, can be changed and deleted: the number is shown, but not sent or checked. An unusual email address can block changes: finding 2.

## 5. The deletion check

It proves the same as before: an old contact with a text like our placeholder doesn't block the deletion. Only the way that row is made has changed, because the route now refuses it.

## 6. The forms

| | Result |
|---|---|
| Double clicks | The buttons are off while saving. A second request for the same contact gets 409 |
| Escaping | React escapes every value; no raw HTML |
| Errors | Refusals are shown in words, except for notes: finding 7 |
| Signing out | A session that has ended still leads to the login page |

## Findings

### 1. Low, best fixed now: the email address keeps its capital letters
`services/crm-service/src/routes/contacts.ts:61`

Email lists, campaigns and cold replies store and search addresses in small letters, and compare them exactly (`services/notification-service/src/workers/emailCampaignWorker.ts:392`, `services/notification-service/src/workers/coldReplyWorker.ts:50`). For a contact saved as "Anna@Example.test", a campaign email goes out without the contact's name and is missing from its history. A cold reply that isn't linked to the contact makes a second one. Opt-outs still work, because lists convert the address before they check it.
*Fix:* add `.toLowerCase()` to the email rule, and a test. The old route had the same gap, but no form used it.

### 2. Low: a stored address that the route refuses blocks every change
`frontend/src/components/contact-actions.tsx:41`, `services/crm-service/src/routes/contacts.ts:61`

The form always sends the name, address and email. Addresses with an accent or a slash are refused here, but accepted when they come from a call, a cold reply or GoHighLevel. Such a contact can't be renamed until its email is changed or emptied.
*Fix:* send only the fields that were changed.

### 3. Low: a note has no limit in the API
`services/crm-service/src/routes/notes.ts:31`, `services/crm-service/src/routes/notes.ts:63`

The 5,000 characters are only checked in the browser. The gateway stops a request at about 100 KB, it needs a login, and the number of requests is limited, so this isn't urgent and isn't new. But a contact's page loads all its notes in full (`contacts.ts:44`), so many large ones make it slow for that customer. An empty note is stored, and content that isn't text gives an error 500.
*Fix:* check in both routes: text, trimmed, 1 to 5,000 characters, and one of the four types. Refuse with an explanation.

### 4. Low: deleting a contact doesn't take its address off email lists
`frontend/src/components/contact-actions.tsx:55`

The question before deleting names calls, notes and tasks. The address also stays on email lists and in cold sequences, and still gets their emails. Someone who deletes a contact because the person asked for no more emails would think that is done.
*Fix:* say so: "Its address stays on your email lists. Remove it there too to stop emails."

### 5. Low: an extension is dropped without a word
`services/crm-service/src/routes/contacts.ts:164`

"415-555-0100 ext 5" is stored as +14155550100. The customer loses the extension, and two people behind one main number can't both be contacts. Nothing dials a contact's number today.
*Fix:* refuse a number with an extension and suggest the address field or a note, or show what was stored.

### 6. Low: two different numbers can count as the same
`services/crm-service/src/routes/contacts.ts:78`, `services/crm-service/src/routes/contacts.ts:159`

One old form is "+" and ten digits without the 1. For a few area codes that is also a real number abroad: +1 431 234 5678 (Manitoba) and +43 1 2345678 (Vienna). If the customer has the second, the first is refused as known. The history of one can also show calls of the other.
*Fix:* when adding, read the numbers that were found and refuse only if `phoneKey` is equal. The history can stay as it is.

### 7. Low: the note form always says "try again"
`frontend/src/components/note-form.tsx:23`, `frontend/src/app/actions/notes.ts:19`

A paused account or too many requests has an explanation, which the contact form shows and this one doesn't.
*Fix:* use `explained` in `createNote` and show the explanation. Finding 3 needs this too.

### 8. Cosmetic
- `tests/integration/tenant-isolation.check.mjs:79`: the comment says that these routes answer 200; contacts, tasks and deals don't.
- `services/crm-service/src/routes/contacts.ts:71`: `null` as the name gives a technical text. The form can't send it.
- `services/crm-service/src/routes/contacts.ts:59`: a zero character in the name gives an error 500 instead of 400. Nothing is stored.
- `docs/public/api/overview.mdx:25`, not from this branch: it names a batch route for contacts that doesn't exist.

## Secrets and private data

None. The numbers and addresses in the tests are invented. No off-limits file, migration or dependency is changed. Nothing here costs money or touches opt-outs. Changes of contacts aren't in the audit log yet (CAL-278).

## Summary for the human

Customers can now add, change and delete contacts and write notes, and I found no way to reach another customer's data with it. The new answers are correct, and nothing else in the repository relied on the old ones. Before merging I would fix finding 1, which is one word, and finding 4, which is one sentence. Findings 2, 3 and 7 are small and belong together. Findings 5, 6 and 8 can wait.

## After the review (main session)

Not rechecked by the reviewer.

- **1, 2, 3, 4, 7 and 8, fixed.**
- **5:** left as it is; the contact's page shows the number that was stored.
- **6, fixed:** a form that is another number too isn't compared any more, for new contacts and for the history.
