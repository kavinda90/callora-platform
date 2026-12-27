# CAL-057 security review: signed click links

Branch `cal-057-signed-clicks`, commit 850a25e against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged while cold email is off. Fix finding 1 before it is switched on.

*Run* means the tests, or cases and changes tried on a temporary copy with the fake database, on loopback. *Read* means by reading only.
Paths are in `services/notification-service/src/`.

## Findings

### 1. Low: the signed text doesn't fix where the send id ends
`lib/coldEmailRender.ts:51`, used in `routes/coldEmailTracking.ts:71`. *Run:* the id and the target are joined by a character that both may contain, and the route
accepts any id. For a few unusual customer addresses the signature therefore also fits another split. Ordinary addresses are not affected.
*Fix:* sign `JSON.stringify(["click", sendId, target])`, and add a test that a changed id with a changed target gets 404.

### 2. Low: some spellings of an address are still not read as a browser does
`lib/coldEmailRender.ts:58,65`. *Run:* `&#38;`, `&#x26;` and `&AMP;` stay as written, and a line break inside the address becomes `%0A`, so the link can lead to a
wrong page. Older than this change. *Fix:* add these spellings, and remove tabs and line breaks from the address.

### 3. Low: a decoded `'` is written back as it is
`lib/coldEmailRender.ts:67`. *Run:* `encodeURIComponent` leaves `'` alone. That is safe in the double quotes of a link, but where the customer's HTML has a link inside a
single-quoted attribute, `&#39;` now ends that attribute early. What follows is percent-encoded, so no attribute with a value and no tag can be added.
*Fix:* `.replace(/'/g, "%27")` after `encodeURIComponent`.

### 4. Low: the tests miss some cases
`__tests__/coldEmailSecrets.test.ts:192-249`. *Run:* all 22 tests still pass when the `click:` prefix is removed, the click hash is cut to 16 characters, only `&amp;` is
decoded, or the route's own checks for text and for a web link are removed.
*Fix:* add a click hash used for an open, and an address with `&quot;` and `&#39;`.

## Answers
- **Another page.** Changed, added or missing target, and another send: 404 and not counted (*run*). The exception is finding 1.
- **Open, click, reply.** An open's hash doesn't work for a click, nor a click's for an open of the same send or as a reply token (*run*). Reply tokens have their own prefix.
- **Comparison.** Constant time; a wrong length, other characters or a missing key give 404 (*run*).
- **Round trip.** 17 unusual addresses (`+`, `%`, accents, emoji, fragment, repeated and nested parameters, 6,000 characters) are accepted, with the same answer
  directly and through a proxy set up as in `bundles/edge` (*run*). The bundles themselves were not started; neither changes the query (*read*).
- **The customer's HTML.** A merge value can't leave a double-quoted link (*run*). Links that aren't tracked stay as written.
- **Links already sent** stop working. Cold email isn't live, so none matter.

## Summary
A tracked link can no longer simply be pointed at another page, and the three kinds of signature are kept apart. One narrow gap is left in how the signed text is put
together, with a one-line fix. Nothing touches tenant scope, unsubscribe links, secrets or cost limits.

## After the review (main session)
1. to 4. Fixed, with tests.
