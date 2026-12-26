# CAL-097 — An opt-out holds however the number is written

Backlog: CAL-097 · Source: `docs/reviews/CAL-093-security.md`, findings 5, 6, 7, 10 and 11 · Rules: CLAUDE.md §4.1, 4.5, 4.7
Planned against `cal-097-phone-optouts`, 53b4051 (contains PRs #50, #53 and #55). No migration, no new dependency.

"Run" below means run on 2026-12-25 in a scratch copy with a temporary Postgres 17 and a fake Vapi. "Read" means only read.

## Acceptance criteria

**Reading a number**
1. One parser, `parsePhone` in `shared/`, decides how a number is read. No other code turns typed text into a number to store in a list, hash, compare for an opt-out or dial. A test fails if a new formatter appears.
2. It gives the result in the table under "The parser" for every row there.
3. For any text, a number the parser allows us to call is exactly the number today's code would dial. Otherwise we don't call it.

**Opt-outs match**
4. After an opt-out for a number on any of the four lists (organisation's do-not-call list, Blacklist page, a lead marked do-not-call, platform list), no call goes to that number, whichever form in the table the opt-out or the lead was typed in. This holds for campaign, follow-up, postponed, outreach and demo calls.
5. Entries stored before this change match too, except those listed under "Rows already stored".
6. Opt-outs of organisation A (its own list, Blacklist, marked leads) never affect or show to organisation B. The platform list applies to all.
7. If any list can't be read, there is no call.

**Unreadable numbers**
8. An unreadable number is never dialled and never answered with success. The person who typed it is told which entry was refused and why: do-not-call list, its CSV import, Blacklist page, campaign import, outreach recipients, demo call, platform do-not-call page.
9. A stored lead whose number we may not call gets the status `INVALID_PHONE`, shown as "Phone number can't be read", not as an opt-out.

**Between check and dial**
10. An opt-out saved while a call waits for its claim stops that call. Nothing is claimed or charged, and the lead ends as `SKIPPED_DNC`.

**Source**
11. A spoken opt-out on an existing entry makes it permanent and records the opt-out as its source, with the date. A second spoken opt-out keeps the first one's source and date.
12. A spoken opt-out is saved even if the parser can't read the lead's number.

**Tests**
13. CI runs the real opt-out check on a real Postgres. Removing the organisation limit, `doNotCall`, the digit comparison, deleted leads, or any one of the four lists makes it fail.

## What happens today (run)

| Case | Result today |
|---|---|
| Organisation's list has `0014155550101` or `+1 415 555 0101 ext 5`; lead is `4155550101` | Dialled |
| Organisation's list has `+44 (0)20 7946 0958` or `00442079460958`; lead is `+442079460958` | Dialled |
| Opt-out for the plain number; lead is `+1 415 555 0101 ext 5` | Dialled as `+141555501015` |
| The same; lead is `+44 (0)20 7946 0958` | Dialled as `+4402079460958` |
| The same; lead's last four digits are full-width | Dialled as `+1415555` |
| The same; lead is `0014155550101` | Refused as an invalid number |
| Blacklist has exactly the lead's text | Dialled when calling-service is asked directly |
| Opt-out saved while the call waits 0.6 s for its claim | Dialled, one unit used |

Where this differs from the backlog text:
- **Blacklist.** It is no longer checked only when a campaign starts. The follow-up run, the sweep for postponed calls and lead search check it too, all by exact text. Outreach and demo calls never do, and nothing checks it at the dial.
- **`001...` on a lead** isn't dialled today. It is refused as invalid, and shown as an opt-out.
- **The gap** is about 3 ms on an idle system, but it includes waiting for the campaign's lock, so it grows when calls of one campaign queue up.
- **The organisation's own do-not-call list has no page.** Only the API uses it (read). The Blacklist page is what customers see.
- **Nothing imports the FTC list** (`compliance/ftcFallback.ts` is a stub). An `ftc` source can only come from a platform admin.
- **The campaign CSV upload strips the text in the browser** (`csv-import.tsx`), so the server can't see an extension: `415 555 010 x1` arrives as the valid-looking `4155550101`.

## The parser

New file `shared/src/phone.ts`, exported from `shared/src/index.ts`. Pure function, no I/O.

```ts
type ParsedPhone =
  | { e164: string; national: string; callable: boolean }
  | { problem: "empty" | "not_a_number" | "no_country_code" | "wrong_length" };
parsePhone(raw: unknown): ParsedPhone
```

`e164` is what an opt-out blocks. `callable` is true only when nothing had to be interpreted. Everything that dials needs `callable`; everything that blocks needs only `e164`.

| Typed | Block | Call |
|---|---|---|
| `4155550101`, `(415) 555-0101`, `415.555.0101`, `1-415-555-0101`, `+1 415 555 0101`, `(+1) 415 555 0101` | `+14155550101` | yes |
| `+44 20 7946 0958`, `+65 8823 0000`, `+39 06 698 12345` | as typed, digits only | yes, if the plan allows abroad (as today) |
| `0014155550101`, `+0014155550101`, `011 44 20 7946 0958`, `00442079460958` | number after the prefix | no |
| `+1 415 555 0101 ext 5`, `x5`, `#5`, `;ext=5` | the number without the extension | no |
| `+44 (0)20 7946 0958`, `+4402079460958`, `+61 (04) 1234 5678` | without the zero | no |
| Full-width digits | the normal digits | no |
| `020 7946 0958`, `8823 0000`, `41555501015` | refused: no country code | no |
| `+1415555`, `+141555501015`, `+1 (0)415 555 0101` | refused: wrong length | no |
| `415-555-0101 mobile`, `tel:+14155550101` | the number: text around it doesn't matter on an opt-out list (`phonesToBlock`) | no |
| `4.155550101E9`, `anonymous` | refused: not a number | no |
| `415-555-0101 / 415-555-0102` | refused | no |

Rules:
- Convert to NFKC and drop invisible direction marks. After an optional extension is taken off, only digits, spaces, dashes, dots, brackets, `/` and one leading `+`, also as `(+`, may remain.
- Without `+`, only a North American number (10 digits, or 11 starting with 1) is accepted. Area code and exchange must start with 2 to 9.
- `+1` needs exactly 10 such digits. Other countries need 8 to 15 digits in total, as E.164 allows.
- `011` counts as a prefix only with at least 10 digits after it, because `0114 ...` is also a UK area code.
- A zero after the country code is dropped, except where it belongs to the number: 39, 378, 379, 225, 229 and 242. This list is from memory; qa confirms it against ITU documents. A missing country here means a refused call, not a wrong one, but its opt-outs would be stored without the zero.

A prototype gave these results, and on 3 million random inputs every callable number equalled what today's formatter dials, and what the campaign import stores (run).

**No dependency.** `libphonenumber-js` would check lengths per country, but it isn't installed, it is about 80 to 150 kB of data (from memory), and it can't give criterion 3 by itself. The rules above take about 40 lines. Reconsider it when calls abroad are sold (CAL-173).

Accepted: `+4155550101` is read as Switzerland, though the person may have meant `415`. The answer therefore shows the number as read, and within one organisation the digit comparison blocks both.

## Approach

**One check.** A new `compliance/optOut.ts` in calling-service has one function, `findOptOut(db, phone, organizationId)`, which reads the four lists. It replaces `isOnDNC` and `hasOptedOut` in `services/vapi.ts` and the list part of `compliance/dnc.ts`. `db` is the client or a transaction. All calls already go through `placeCall` or `initiateCall` (read), so this one place covers campaigns, follow-ups, postponed calls, outreach and demos.

**Two moments.**
1. In `preflight`, as today, so a refusal costs nothing.
2. Again as the last statement of the transaction in `claimCall`, after the lock, the claim and the charge. An opt-out found there rolls everything back. `withoutDetails` must let `DNCBlockedError` through.

A demo call has no claim, so its second check runs just before `meterAndCharge`.

**What remains.** Between the last check and the request are the commit, reading the cached Vapi key and opening the connection. In my run this took 0.2 ms at the median and 1 ms at most, against 2.8 and 7.3 ms today. That is without the network; reading the key takes longer when its 60-second cache has expired. A demo also has the charge in between. An opt-out saved after that is missed for this one call and stops the next. Closing it fully would mean making opt-outs wait for Vapi, up to 30 s, which is worse.

**Stored text stays as typed.** Leads, outreach recipients and Blacklist rows are checked by the parser when saved, but keep the same text as today. Rewriting them would change which lead an outreach call finds (`routes/internal.ts:454` compares exact text), and that lead's consent could allow a call that is refused today. It would also break the duplicate check of the campaign import.

## Rows already stored

| Where | How old rows match |
|---|---|
| `Lead.phone` with `doNotCall`, `Blacklist.phoneNumber` | Text is readable. Postgres compares digits: the stored digits must contain the number's national part. Covers every form in the table, also `020 7946 0958` and `... mobile` |
| `DncEntry.phoneE164` (platform) | Looked up in the fixed list of old forms, plus a range for longer entries (an extension stuck to the end). Uses the existing index |
| `DNCEntry.phoneHash` (organisation) | Can't be read back. The number being called is hashed in each old form and all hashes are looked up |

The digit comparison:

```sql
strpos(regexp_replace(normalize("phone", NFKC), '[^0-9]', '', 'g'), ${national}) > 0
```

If the national part has fewer than 7 digits, use all digits. The comparison can only block more than today, never less. Blacklist rows also need `"deletedAt" IS NULL`, which raw SQL doesn't get from the Prisma extension.

Old forms, for country code `c` and national number `n`: each of `+`, nothing, `00`, `+00`, `011`, followed by `cn` or `c0n`; for North America also `+n` and `n`, elsewhere also `0n` and `n` if `n` has 7 digits or more (typed as at home: `020 7946 0958`).

The platform range is `phoneE164 >= P AND phoneE164 <= P || '9999999' AND phoneE164 LIKE P || '%'`. `LIKE` alone reads the whole table: 20 ms with a million rows, against 0.02 ms with the range (run).

**What can't match:**
- A hashed entry typed with an extension: the hash includes the extension digits. Trying every extension of up to 3 digits is 3,335 hashes and 35 to 40 ms per call; 4 digits takes about 290 ms and logs a slow query (run, 300,000 entries). See decision 4.
- A hashed entry whose digits were partly full-width: those digits were thrown away.
- A platform row saved before CAL-093 with brackets or spaces. The lead that asked is still marked, so its own organisation is covered.

**Why no migration.** A migration can't help the hashed rows, and the readable ones match without one. The product isn't live, so there may be no such rows. Before go-live, an operator counts them, read-only:

```sql
SELECT count(*) FROM "DNCEntry";
SELECT count(*) FROM "DncEntry" WHERE "phoneE164" !~ '^\+[1-9][0-9]{7,14}$';
```

**Cost (run).** 600,000 leads, half in one organisation, 12,000 opted out: 24 to 30 ms, against 39 ms for today's query. 20,000 Blacklist rows: 17 ms. The check runs twice per call, and the second run holds the campaign's lock for that time.

## The Blacklist

The check at the dial decides. The filters in Start, the follow-up run and the sweep stay: they still leave out exact matches early. A lead that only matches in another form is refused at the dial and marked `SKIPPED_DNC`. The run's count can therefore include a few leads that are then refused.

`POST /api/blacklist` refuses what the parser can't read, finds an existing entry by digits, and returns the number as read. Lead search (`/internal/scrape`) uses the same comparison. Both use a shared `isBlacklisted(db, organizationId, phone)`, as does calling-service.

## The source of a repeated opt-out

In `appendToDnc` (`services/callSignals.ts`):
1. Upsert with `expiresAt: null`, as today. This is what blocks.
2. Then update `source` and `addedAt`, only where the source doesn't start with `call_hard_stop:` yet.

If the second step fails, the entry still blocks and one warning is logged, without the number.

It saves the number from the signed Vapi event and the lead's number, if they differ. If the parser can't read the event's number but it has the form `+` and 8 to 15 digits, it is saved as it is: a call placed before the deploy may have used such a number.

The unused `addToDnc` in `compliance/index.ts` replaces the source every time; remove it.

Platform page (`platform-service/src/routes/dnc.ts`), by reading: adding a number that already has an entry answers 409 even if that entry has expired or will expire, so the number becomes callable. Extend the entry instead when the new one lasts longer. Write the audit row.

## Changes by owner

Changes to `shared/src/**` affect every service. These are additions only. Architect sign-off: given by this plan, for the two files in task 1.

| # | Owner | Files | Task |
|---|---|---|---|
| 1 | backend-dev (shared) | `shared/src/phone.ts`, `shared/src/blacklist.ts` (new), `shared/src/index.ts` | `parsePhone`, the old forms, a text for each `problem`; `isBlacklisted` |
| 2 | backend-dev (calling) | `services/calling-service/src/**` | `compliance/optOut.ts`; both checks; remove the formatters in `lib/phone.ts` and `services/vapi.ts`. `routes/compliance.ts`: refuse with 400, and the import returns `refused: [{ row, reason }]` (first 100) next to `skipped`. `routes/demo.ts`: 400 before a campaign or lead is created. `callSignals.ts`: source. `routes/webhook.ts`: pass the event's number on |
| 3 | backend-dev (campaign) | `services/campaign-service/src/routes/campaigns.ts`, `src/workers/campaignWorker.ts` | Import accepts only `callable`, stores the same text as today, returns `refused`. The worker sets `INVALID_PHONE` for that refusal |
| 4 | backend-dev (lead) | `services/lead-service/src/routes/blacklist.ts`, `src/routes/internal.ts` | Blacklist and lead search as above; a found lead that isn't callable is skipped |
| 5 | backend-dev (notification) | `services/notification-service/src/routes/outreachSequences.ts` | Refuse recipients whose phone isn't callable; return `refused`; store the typed text |
| 6 | backend-dev (platform) | `services/platform-service/src/routes/dnc.ts` | Parser, and extending an entry |
| 7 | backend-dev (crm) | `services/crm-service/src/services/ghlSync.ts` | A reply through GoHighLevel stops outreach recipients by number, not by exact text (`handleInboundMessage`) |
| 8 | frontend-dev | `frontend/src/components/csv-import.tsx`, `blacklist-manager.tsx`, `lead-call-details.tsx`, `leads-bulk-list.tsx`, `app/(dashboard)/outreach/[id]/OutreachControls.tsx`, `app/(dashboard)/demo/page.tsx`, the admin DNC page and the Server Actions they use | Send the CSV text unchanged; show refused rows with their reason; show the number as read; label for `INVALID_PHONE`. No parser in the frontend. Return errors through the existing `explanation` pattern, because a thrown Server Action error loses its text in production |
| 9 | qa | `tests/integration/opt-outs.check.mjs`, `tests/integration/repeat-calls.check.mjs`, `tests/_stubs/callora-shared.ts`, `tests/phone.test.ts`, `**/__tests__/**` | See "Tests" |
| 10 | devops | `.github/workflows/ci.yml` | Build calling-service and run the new check in the `migrations` job |

For a refused lead, calling-service answers 451 with `error: "dnc_blocked"` and `source: "unreadable_phone_number"`. Today's worker and the outreach worker already handle that `error` correctly, so services can be deployed in any order.

CRM contacts are left as free text. Nothing dials them or compares them with an opt-out (read), and refusing them would lose GoHighLevel contacts. If contacts can ever be called, they go through the parser first.

**Schema:** none. `Lead.status` is a string, so `INVALID_PHONE` needs no migration.

## Cross-cutting checks

| Check | Where |
|---|---|
| Tenant scoping | The two raw queries and the hash lookup in `optOut.ts`, `isBlacklisted`, the GoHighLevel reply. The organisation comes from the verified login or the claimed lead |
| `getSecret()` | Unchanged. `DNC_HASH_PEPPER` stays in the environment; if it is missing, no call |
| Quota and spend cap | Unchanged. The second check runs before the charge is committed |
| DNC and consent | The core of this item. Consent is still read from the called lead only; both numbers are compared through the parser |
| Webhook signatures | Unchanged. The number is used only after the signature check |
| Audit log | Existing rows stay; extending a platform entry writes one. No phone number in new logs or import answers |

## Tests

**Unit (qa)**
- `parsePhone`: every row of the table, non-strings, 65 or more characters. A seeded random test for criterion 3 against a frozen copy of the old formatter.
- Each route in criterion 8: refused with a reason, nothing stored, and the good rows of the same request saved.
- `callSignals`: criteria 11 and 12, and a failed second step.
- The dial is refused when each of the four reads fails.
- A root test that fails on a new phone formatter in `services/` or `frontend/`. Allowed: the parser, and the area-code helpers that choose a caller number or time zone.
- 17 test files in calling-service replace `@callora/shared` with their own object, so the real parser must be added there, as the shared stub does for `checkTenantSession`.

**Real Postgres in CI:** `tests/integration/opt-outs.check.mjs`, built like `stripe-events.check.mjs`: local database only, network guard, child process with a time limit, never skips, removes its rows. It must run before `org-deletion.check.mjs`, which refuses a database that has organisations. It calls the built `findOptOut` through the real client:
- every form in the table on each of the four lists, against the plain number; a similar number that must pass;
- hashed and platform rows written as the old code wrote them;
- a deleted lead that opted out blocks; a removed Blacklist row doesn't; an expired platform entry doesn't;
- **cross-tenant:** B's list, Blacklist and marked lead don't block A; with the same number on both, only the owner is blocked;
- `isBlacklisted` and the GoHighLevel reply query, both with a second organisation;
- criterion 11 with the real upsert.

qa then makes the breaks in criterion 13 one at a time, and records that each fails.

**Whole path,** in `repeat-calls.check.mjs`, which starts the built bundles:
- a Blacklist entry in another form stops a campaign, a follow-up, a postponed and an outreach call;
- criterion 10: hold the campaign row with `ctx.lockRows`, ask for the call, save an opt-out, release: no request, no attempt, no unit;
- an unreadable lead ends as `INVALID_PHONE` and the campaign completes.

CI uses Postgres 15; I ran the queries on 17. `normalize()` needs version 13 and a UTF-8 database (from memory), which the CI check confirms.

## Can deploying this cause a call that isn't made today?

No new number becomes callable:
- A callable number is always one that today's code dials in the same form (criterion 3).
- Numbers that today are refused (`001...`) or dialled wrongly (`ext 5`, `(0)`) are refused, not corrected and called.
- No stored text or consent changes, and outreach finds the same leads.
- Every other change adds a reason to refuse.

One side effect: a refused call uses no quota. In a campaign that would have stopped at its limit, leads further down the list can be called that would have waited until the next start or month. A customer has started that campaign, and every check applies to them.

Fewer calls: leads with an extension, a `(0)`, a trailing word or an impossible area code are no longer called until someone enters the number again.

## Risks and rollback

- **Blocking too much.** Two numbers can share their last digits across countries. Within one organisation this blocks a call that was allowed; it never allows one.
- **A slow check holds the campaign's lock.** If an organisation has far more opt-outs than measured, claims get slower. The transaction's time limit then refuses the call. An index needs a migration, so it waits until measurements ask for it.
- **An import that worked now reports refused rows.** Intended; the message says how to write the number.
- **Rollback:** revert the PRs in any order. New entries are stored in forms the old code reads, with one exception (review 3): the old code dials a lead typed with an extension or a `(0)` as a wrong number, and an opt-out typed the same way and saved by the new code doesn't stop that. Before a rollback, mark every lead whose phone `parsePhone` doesn't call callable as do-not-call, and do the same for leads added afterwards. Old code doesn't call `INVALID_PHONE` leads. The gaps in "What happens today" come back.

## Order

1. Task 1, with its unit tests.
2. Tasks 2 to 7, in parallel.
3. Task 4 also limits the number of Blacklist entries per organisation and refuses text longer than 64 characters after NFKC (review, re-review 2). Tasks 4 and 6 read opt-outs with `phonesToBlock`. Task 8 after 3, 4 and 5. Tasks 9 and 10 with task 2.
4. Security review, then merge.

Suggested PRs: (a) tasks 1, 2, 9 and 10, which close the legal gap; (b) tasks 3, 4, 5 and 8, so people are told; (c) tasks 6 and 7. Until (b) is merged, unreadable leads are refused but shown as opted out.

## Decisions for the user

1. **Numbers with an extension.** Recommended: an opt-out for `... ext 5` blocks the whole number, and a lead with an extension is not called. The alternative, calling the main number, reaches people who may not be the contact.
2. **Numbers written `001...` or `+44 (0)...` in a lead list.** Recommended: refuse and say how to write them. Converting them is friendlier, but it starts calls that aren't made today, so it needs your approval.
3. **The Blacklist applies to every call, demos and outreach included,** and a lead refused for it stays skipped after the entry is removed, as for the do-not-call list. Recommended: yes. Our privacy page already says the blacklist is checked before calls.
4. **Old entries on an organisation's own list that were typed with an extension.** Recommended: count the entries before go-live. If there are none, do nothing. If there are, try extensions of up to 3 digits in the first check, at about 40 ms per call, or ask those customers to upload their list again.
5. **A spoken opt-out replaces the old source and date,** such as `ftc`. Recommended: yes, and keep the first date if the person asks again. The old source is then gone. A lawyer should confirm which date and proof we must keep.
6. **Who may remove a person's own opt-out.** Today a platform admin can delete any platform entry, spoken ones included. Not changed here. Recommended: a separate backlog item with legal advice.
7. **A "STOP" text message received through GoHighLevel** stops the outreach sequence, but doesn't block calls. Not changed here. Recommended: a separate backlog item; whether it counts as an opt-out from calls is a legal question.

## Log
- 2026-12-25 backend-dev, main session: tasks 1 and 2 built. Added to the plan: `(+1)` stays callable as today, and entries typed in a country's own form match. The platform range is `gte`/`lte` with a prefix check in code, once with and once without the zero
- 2026-12-25 architect: spec and plan. Run: today's cases, the parser prototype, both checks patched into a copy of calling-service, query times. Not run: real Vapi, the bundles, Postgres 15, the frontend.
- 2026-12-26 qa: `opt-outs.check.mjs` (23 cases), 16 cases in `repeat-calls.check.mjs`, `tests/phone-formatters.test.ts`. Every break in criterion 13 fails the check. Found and fixed: platform rows of ten bare digits, and Benin (229), which keeps its zero. The country list is from memory: check it with ITU before calls abroad are sold (CAL-173)
- 2026-12-26 backend-dev, frontend-dev, main session: tasks 3, 4, 5 and 8 built on `cal-097b-refusals`, except the admin do-not-call page (part 3). At most 10,000 Blacklist entries per organisation can be added (decision for the user); longer lists keep blocking. Not checked in a browser. Open: a demo call refused for another reason than the number has no text for the customer (CAL-183)
- 2026-12-26 main session: tasks 6 and 7 and the admin do-not-call page built on `cal-097c-admin-ghl`. Extending an entry keeps its source and date. The admin page's filter also went to a page that doesn't exist; fixed. Not checked in a browser
