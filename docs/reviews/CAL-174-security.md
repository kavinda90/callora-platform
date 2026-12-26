# CAL-174 (parts 1, 2, 3 and 5) — security review

Branch `cal-174-shared` (213fe68) vs `origin/main`. Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-174-gemini-limits.md`

**Verdict:** PASS WITH NOTES

I found no way to a Gemini request without both checks in the changed services, no mixing of organisations, and no new email or charge. Findings 1 to 3 should be fixed on this branch: they are new and small. Findings 1, 2 and 4 only have an effect once inbound emails arrive with a body, which the plan says they don't today (CAL-030, CAL-031; read, not run).

No off-limits file, migration or dependency changed. *Run* means I ran it; everything else is by reading.

## Findings

### Medium
**1. New and older: one hostile email can freeze the `io` process, live calls included.** The text comes from strangers, and `io` has one thread for calls, billing and email. Times are on a fast Mac (*run*); production has 0.75 CPU.

| Where | Input | Time | |
|---|---|---|---|
| `services/notification-service/src/routes/coldEmailInbound.ts:80` | `<div` repeated, 400 KB | 17 s before, 34 s now | the new line doubles it |
| same file, `:75` and the general tag line | `<style` or `<` repeated, 200 KB | 5 s and 17 s | older |
| `services/notification-service/src/lib/optOut.ts:50` | `<` and then 50,000 `@` | 1.4 s | new |
| `services/notification-service/src/lib/optOut.ts:16` | three lines of `From:`, then 49,000 `*` | 0.9 s | new |

The time grows with the square of the size, and the route accepts 5 MB, which would take hours. `htmlToText` runs before the reply token is checked, so any sender to the reply domain can trigger it, not only a recipient.
*Scenario:* someone sends an HTML email with 400 KB of `<div`. For over 30 seconds no call tool, webhook or health check gets an answer.
Fix (each timed at 8 ms or less, the first two on 5 MB):
- `:80`: `[^<>]*` instead of `[^>]*`; the general tag line: `<[^<>]+>`.
- `optOut.ts:50`: `<(?=[^<>\s@/]*[@/])[^<>\s]*>`; `optOut.ts:16`: `[ \t*]{0,20}`.
- `<style` and `<script`: cut the HTML to about 50 KB first, and call `htmlToText` after the token check.

The current speed test (`optOut.test.ts`) uses only `On 1 ` and `From:`, and still passes when `MAX_CHARS` is removed (*run*).

**2. New: ordinary replies are taken as opt-outs, and Gemini can't correct it.** `services/notification-service/src/lib/optOut.ts:54-75`, `coldEmailAi.ts` `classifyReply`.
The plan says a false match "only means one email fewer". It also suppresses the address for good and creates no task or deal, so the customer loses an interested lead. All *run*, all `UNSUBSCRIBE`:
- "Interested, but I don't want to get locked into a long contract. Can we talk?"
- "I don't want to receive a generic proposal, can we do a call Tuesday?"
- "Can clients opt out of the contract after a year?"
- "Does it stop contacting leads once they reply?"
- "No further contact needed until Tuesday, see you then."
- "Sounds good." above a disclaimer with "remove this email from your system", or a signature with "To unsubscribe from our newsletter click here".
- "Oui, mardi." from French Gmail as HTML, or "Ja gerne." from German Outlook, when the quoted mail says "reply stop". Only English headers are recognised.

Fix: split the list. Clear requests ("remove me", "unsubscribe me", a line that is only "stop") decide alone. The loose ones (`want to get|receive|hear`, `opt out`, `unsubscri` inside a sentence, `stop … contacting`, `no further`, `remove this email`) decide only when Gemini is refused or fails.

**3. New: a refused click hides a finished coaching digest.** `services/campaign-service/src/services/coachingAnalyzer.ts:234` and `:277`.
The digest is set to `PENDING` before the check and to `FAILED` after a refusal. *Run:* a digest that was `EMAILED`, with its insights, became `FAILED` after one refused request. The page links only to `READY` and `EMAILED` (`frontend/src/app/(dashboard)/coaching/page.tsx:78`), so it can't be opened any more, and the weekly job skips it because `emailedAt` is set.
*Scenario:* a customer at the spend cap, or during a billing outage, asks for a digest again and loses last week's.
Fix: on a refusal, put back the earlier status if the digest already had content.

### Low
**4. New: opt-outs the words miss.** `optOut.ts:19`, `:54-75`. Gemini still sees these, so they are lost only when it is refused or fails, which is the case the list exists for (criterion 8). All *run*:
- Wrapped lines, as in most plain-text mail: "…so please remove⏎me from your list".
- "On December 1 I asked you to unsubscribe me." above "On Mon, Dec 1 … wrote:". The header pattern starts at the first "On" and removes the request.
- A non-breaking space in "remove me"; HTML with `&rsquo;` or `&#8217;` in "don't".
- "Please remove jane@acme.com from your list", "Remove from list", "unsub", "Stop, thanks", "*STOP*", "Please do not send any more emails", "Delete my data".
- Answers below an Outlook header or an unmarked quote.

Fix: turn single line breaks and `\u00a0` into spaces for the many-word patterns, decode those entities, don't let the header pattern cross an empty line, and add the phrases.

**5. New: a half-indexed call stays half-indexed.** `services/calling-service/src/services/transcriptRag.ts:120`, `:140`.
*Run:* Gemini failed at the third of 8 pieces. Two rows were kept, and a repeated report did nothing because rows exist. Before, a failed piece was skipped and a repeat tried again. Related and older: reindexing deletes the old rows first (`:135`), so with Gemini down it answers 200 and leaves none (*run*).
Fix: delete the call's rows when a run stops early; embed first, then replace.

**6. New: the guard test accepts common mistakes.** `tests/gemini-guard.test.ts:26`, `:51-70`. *Run*, all accepted:
- one `next()` before a loop of requests, before two requests, or around a retry helper;
- `budget.next()` without `await`, or with its error caught and ignored;
- `fetch` to `aiplatform.googleapis.com`, and `generateImages`.

At run time, only the first request would then be checked. Fix: require an awaited `next()` in the same loop or callback as the request, and one per request; add that host and method.

**7. New: tests that don't notice a break** (*run*, by changing a copy):
- `transcriptRag.ts:203`: without the organisation filter in the search for "Any" outcome, all tests pass. The filter is there and works (*run* on Postgres), but this is tenant isolation and needs a test.
- `coachingDigestWorker.ts:151`: without `emailedAt: { not: null }`, digests that were made but never emailed would be skipped.
- `callConfig.ts:46`: returning instead of throwing on other errors leaves the request without an answer.

**8. Older, now visible: the reasons don't always reach the customer (criterion 5).**
- "Generate now" sends `userId: null` (`GenerateButton.tsx:16`). Prisma rejects that before the limits are checked (*run*; the rest of CAL-085), so for an admin the button always fails and never shows a refusal.
- A shadow run stopped midway shows `FAILED` without `ai_limit_reached`; `ShadowModePanel.tsx` never shows `errorMessage`.
- `runShadow(...).catch(() => {})` (`callConfig.ts:455`): if the database fails midway, the run stays `RUNNING` and nothing is logged.

**9. Older:**
- `coldReplyWorker.ts:92`: the opt-out suppresses the address the reply came from, not the one we wrote to. A reply from an alias leaves the original address free for other sequences. A failed save is ignored (`.catch(() => {})`). Fix both before cold email is switched on.
- Two weekly digest jobs at the same time send every digest twice (*run*: 4 emails for 2 users).
- `callConfig.ts:620`: `?k=abc` gives a 500 after the search was paid for (*run*). No injection: the value is always a number.

## What holds
- **The check.** Billing refusing, failing, slow or unreachable, no subscription, a failed read: all refuse. 40 checks at once with 10 cents left: exactly 10 passed (*run*, real billing code on Postgres). The token limit can be passed slightly by requests at the same moment; the plan accepts that.
- **The budget** can't be used for more requests than reserved. Every caller takes the organisation from the login or from the lead's row.
- **`BILLING_SERVICE_URL` in `io`** (*run*, the built bundle, another port). `coldEmailBilling.js` is loaded before the line runs, through `emailMarketing.js`, and still calls `http://billing-service:4006` for both the cap and the Stripe usage. In the built files only it and the new check read the variable. Nothing was called during start, and no loop is possible: billing's check makes no request. During shutdown a check is refused.
- **A live call.** With Gemini hanging: an empty result after 1.80 s; with billing's row locked: 1.00 s (*run*). No unhandled rejection. The call's own database queries come on top.
- **Tenants.** Organisation A can't reindex or find B's call (*run*). The raw SQL is parameterised.
- **Repeated presses.** One cent per search, up to 4 per shadow run, ended by the cap and the gateway's rate limit. The same call indexed twice at once: 8 rows, one extra request (*run*).
- **Campaign.** Grouped per customer; a refusal or failure stays with that customer. An emailed digest is neither generated nor sent again (*run*). Blocked and deleted organisations are skipped as before.
- **Logs.** The changed lines hold the organisation, a code or a status; no transcript, query or vendor text in the bundle's log (*run*).

## What I ran
In a copy, with no internet and Google faked:
- The suites of calling (413), campaign (148) and notification (1380) and the root tests (1279): all pass.
- The built `io` bundle and the campaign workers, on my own Postgres 17 (port 54395, since deleted). pgvector was replaced by a stand-in, so real vector search was not tested. Redis was not available, so no queue was tested.
- About 80 made-up replies, 35 hostile texts and 54 changes to the code. The tests noticed 42 of the 54; those that matter among the rest are in findings 1 and 7.

Only read: the frontend, the compose files, `webhook.ts`, and that inbound events have no body.

## Summary for the human
This does what it promises: every AI request in these three services now stops when a customer's limit is reached or can't be checked, and cold email still reports nothing to Stripe. It can be merged once three small things are fixed: a refused click must not hide a finished coaching digest, interested replies such as "I don't want to get locked into a long contract" must not count as opt-outs, and a specially made email must not be able to freeze calls. The last two do no harm today, because inbound emails don't arrive with text yet, but they must be fixed before that changes. After the deploy, start one shadow run and check the log for "spend-cap check could not be completed".

## After the review (main session)
- **1, 2, 4:** fixed in `lib/htmlToText.ts` (new), `lib/optOut.ts`, `lib/coldEmailAi.ts` and `routes/coldEmailInbound.ts`. HTML is read only after the reply is attributed, and in linear time. Clear requests decide alone; loose phrases only when Gemini gives no answer. Still open: an answer below an Outlook header or an unmarked quote.
- **3:** fixed. A finished digest keeps its status when a new attempt is refused or fails.
- **5:** fixed. All pieces are embedded first and stored in one transaction; a failure keeps what was there.
- **6:** fixed. Each request needs its own awaited `next()` in the same loop or function, whose error isn't caught before it.
- **7:** tests added for all three.
- **8:** the shadow run page shows that the limit stopped a run, and a run that breaks is logged (it still stays `RUNNING`). "Generate now" for admins stays with CAL-085.
- **9:** `?k=abc` fixed. The opt-out address and the swallowed save are CAL-181; two digest jobs at once are filed with CAL-182.

## Re-review
213fe68..8f17179 · security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES

Every fix does what it says, and nothing new breaks the limits, tenant isolation or live calls. No digest is emailed that wasn't before. One note should be fixed before inbound emails arrive with text: some interested replies still count as clear requests (R1).

### The earlier findings
| | Result |
|---|---|
| 1 freezing | **Fixed.** 220 random mixes of 5 MB HTML: 64 ms at most. 900 random mixes of 50,000 characters for the opt-out words: 33 ms at most (*run*). HTML is read only after the reply is attributed |
| 2 false opt-outs | **Partly.** Of the replies listed in finding 2, none is on the clear list any more. Others are: R1 |
| 3 finished digest | **Fixed** for a refusal and for a Gemini failure, from `READY` and `EMAILED` (*run*). Rarer ways remain: R2 |
| 4 missed opt-outs | **Mostly fixed.** Wrapped lines, odd spaces, entities, "On December 1 I asked…". The rest: R4 |
| 5 half-indexed call | **Fixed** (*run*, below) |
| 6 guard | **Fixed**: all eight mistakes are rejected (*run*). It now also rejects correct code: R3 |
| 7, 8, 9 | As described. `?k=abc` I only read this time |

### New notes
**R1. Medium, new list, no effect until emails have text: interested replies and automatic footers on the clear list.** `services/notification-service/src/lib/optOut.ts:93-114`. All *run*; Gemini isn't asked, the address is suppressed, and no task or deal is made:
- "If you don't email me the quote by Friday I'll go with another vendor." and "If you don't contact us by Tuesday we'll go elsewhere." (`:109`)
- "You never contact us back! I'm still interested." (`:109`)
- "We want to unsubscribe from our current vendor and move to you. Price?" (`:96`)
- "Could you take us off Salesforce by March? Then yes." (`:98`)
- "No more emails, let's get on a call. Tuesday 3pm?" (`:113`)
- "Interested. Please remove me from cc and add Jane, our buyer." (`:93`)
- An automatic answer or signature: "If you no longer wish to receive these emails, click here." (`:114`), "If you do not want to receive our newsletter, please unsubscribe." (`:95`)
- A disclaimer: "Do not email us confidential information." (`:109`)

Fix: a sentence that begins with "if", or has "you" before "don't" or "never", is only loose. Also move to the loose list: "want to unsubscribe" followed by "from our", "take us off" not followed by "your", "this" or "the … list", and "no more emails" followed by a comma and more text. Moving them costs little, since Gemini still judges them and they count without it.

**R2. Low, mostly older: other ways a finished digest is lost.** `services/campaign-service/src/services/coachingAnalyzer.ts:220`, `:250`, `:300-304`. All *run* on a digest that was `EMAILED`:
- Gemini's answer has insights but no headline: the old insights are deleted first, then the code throws. The digest stays `PENDING` with no insights, and the weekly job skips it.
- Two attempts at once that both fail: the second reads `PENDING` as the earlier status, so it ends as `FAILED`.
- The user's calls were given to someone else: `SKIPPED`.
- An insight of an unknown kind: `READY` with only some of the insights.

Fix: check the answer first, then replace insights and digest in one transaction; for a digest that has a headline, don't set `PENDING` or `SKIPPED`.

**R3. Low, new: the guard rejects code we write.** `tests/gemini-guard.test.ts:65-82`. Rejected although correct (*run*):
- a request inside `timeVendorCall("gemini", …, () => model.generateContent(prompt))`. `services/lead-service/src/services/gemini.ts:67` is written like this and CLAUDE.md §5 asks for it, so **part 4 will hit it**;
- one `next()` and then a request in each branch of an `if` or `? :`;
- `try { await budget.next() } catch { return null }`, or a `catch` that throws again.

It fails safely. The risk is the way around it: moving `next()` into the wrapper times a refusal as a Gemini failure, and inside a circuit breaker one customer's refusals could stop Gemini for all. Fix before part 4: allow a callback passed straight to `timeVendorCall` or `geminiBreaker.exec` (`gemini.ts:66` nests both), and a `catch` that always returns or throws. Still accepted, by design or by hand only: `next()` in an `if`, another organisation's budget, `generateVideos`.

**R4. Low: opt-outs that neither list has** (*run*). They matter only when Gemini gives no answer: "dont email me again" (no apostrophe, common on phones), "unsuscribe", "unsubcribe", "stop pls", "Stop this.", "STOP - Jane", "This is spam, stop", "No emails please", "Don't send emails to this address", "please remove my work email", "Please take jane@acme.com off your list", "Remove Acme Ltd from your database". An answer below an Outlook header stays open, as noted.

**R5. Low: quoted text that still counts** (*run*), only without quote marks and if our own mail held such words: headers in other languages (Spanish "escribió:"), without a date's digits, over 300 characters long, or with an empty line in the middle. Our own footer is always removed.

**R6. Low: tests that don't notice a break** (*run*, 4 of 15 changes):
- without the transaction in `transcriptRag.ts`, all tests pass;
- without user and week in the lookup of the earlier digest (`coachingAnalyzer.ts:220`);
- without a Gemini key, loose phrases ignored (`coldEmailAi.ts`);
- `head` not dropped from the HTML.

### The transcript index on real Postgres (*run*)
- Three reports at once, 20 rounds, and three reindexes at once, 20 rounds: always 25 rows from a single run, no deadlock. The losers log "insert failed". They still pay for their own embeddings, as the plan accepts.
- An insert that fails at row 13, or an embedding that fails: the old 25 rows stay.
- **Connections:** none is held while Gemini works. A transaction of the same shape took 7 ms. With a very slow database (0.3 s a row) Prisma ended it after 5 seconds and the old rows stayed.

### What I ran
In a copy, without internet, Google faked: the suites of calling (419), campaign (152), notification (1466) and the root tests (1288), all passing; 111 replies against both lists; the timings; the index and digests on my own Postgres (port 54395, since deleted; pgvector replaced by a stand-in); 30 code samples against the guard; 15 changes to the code. Only read: the frontend, and the order in the inbound route. The `io` bundle was not run again, as it didn't change.

### Summary for the human
The fixes hold, and this can be merged. A hostile email can no longer freeze calls, a call is indexed whole or not at all, and a refused click no longer hides a finished digest. Before replies with text are switched on, shorten the list of words that unsubscribe someone without asking Gemini: today it would drop an interested person who writes "If you don't email me the quote by Friday I'll go with another vendor". Before part 4 is built, let the guard test accept the way lead-service already calls Gemini.

## After the re-review (main session)
- **R1:** fixed for all the examples. A sentence that begins with "if" never decides alone, nor does "you never" or "you don't".
- **R2:** fixed. A finished digest isn't touched until a complete new one replaces it, together with its insights, in one transaction.
- **R3:** fixed. The guard sees through `timeVendorCall` and a breaker's `exec`, but still rejects `next()` inside them. It accepts one request per branch and a `catch` that ends by returning or throwing.
- **R4:** the examples are on one of the two lists. An answer below an Outlook header stays open (CAL-181).
- **R5:** left; it needs our own mail to hold such words.
- **R6:** tests added for all four.
