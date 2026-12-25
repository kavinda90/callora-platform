# CAL-103 — security review

Branch `cal-103-tenant-writes` vs `origin/main` (HEAD 9ad95d6; code 5f72947). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-103-tenant-writes.md`. Origin: `docs/reviews/CAL-098-security.md` findings 4 to 6.

**Verdict:** PASS WITH NOTES

The places the plan lists are fixed, and every new filter works on a real migrated Postgres and stays in one organisation. I found no way around the fixes except finding 4 (Low).
Findings 3 to 5 come from this change, are Low and don't block the merge. Findings 1 and 2 are older, are not in the plan, and let one organisation affect another. They need backlog items and a fix before go-live.

## Verified by running
A private Postgres 17 with all migrations, two organisations (A and B) with the same kinds of records, and the real built Express routers and workers, called over HTTP with A's token. BullMQ, Redis, the rate limiter, Resend and Gemini were replaced with stand-ins; nothing left the machine.

| Check | Result |
|---|---|
| Cold and outreach steps: PATCH and DELETE of B's step through A's sequence, and through B's sequence | 404. A foreign and a missing step give the same PATCH answer. A's own step is changed and deleted, and nothing else |
| Cold and outreach recipients with B's `contactId` or `leadId`, B's deleted contact, or an unknown ID | 404, nothing saved |
| The same with A's own IDs, A's soft-deleted records, `""`, `null`, or no ID | 200, one recipient added |
| The same with `{ "not": "x" }` as the ID, and 5,000 unknown IDs in one request | 400 and 404 |
| Cold senders: PATCH and DELETE | B's: 404. A's own: 200 and 204 |
| Campaign `listIds` on PATCH: B's list alone, or mixed with A's | 404. A's own: 200 |
| A link to B's list already stored on A's campaign | Hidden in the detail, not counted by send, and its members not queued by the worker. With only B's list linked, send answers 400 |
| Automation `templateId` on POST and PATCH | B's: 404. A's own, used twice: 201. PATCH without a sequence: 200 |
| Deals, tasks and notes with B's `contactId`, `leadId` or `assignedToId`; `{ "set": "userB" }` and arrays as IDs | 404 |
| The same with A's own IDs, soft-deleted records, and `assignedToId: null` | 201 or 200 |
| Contact detail with B's lead, deal, task and note linked to A's contact | Only A's records returned |
| Blacklist delete, `/internal/scrape` `campaignId`, coaching `userId` | B's: 404. A's own: accepted (scrape then stopped at the quota check, as A had no plan) |
| Local-presence numbers whose Vapi ID B holds in any of the four tables, or that is in the pool | 404. A's new number: 201, repeated: 409, PATCH with its own ID: 200 |
| Cold reply worker with a stored link to B's contact and lead | The task it creates links to neither. With A's own records, both links are kept |
| Checksum of B's rows (every table with `organizationId`, plus steps, senders, list members and campaign lists) around A's requests | Unchanged |

## Findings from before this change
**1. Medium: one organisation can get another's phone number paused.** `services/calling-service/src/services/numberReputation.ts:105-107` finds the organisation behind a number with `findFirst({ where: { e164 } })`. The phone number is typed by the
tenant (`src/routes/callConfig.ts:504-512`), is not unique and is not verified, and `isAnotherOrgsNumber` compares only the Vapi ID. The daily scan (`src/workers/numbersWorker.ts:55`) can therefore judge B's number on A's calls.
*Run:* B had a 50% answer rate. A, with 60 unanswered calls, registered B's phone number under a made-up Vapi ID and got 201. The first scan paused A's own row. After B's row was next updated, as each dial from it does (`vapi.ts:165-170`), the next
scan set B's number to `PAUSED` with `answer_rate:0.0%`. B then stops dialling from it. It needs 50 calls in 7 days in A, with under 10% answered. Which row is found depends on database order. By reading, the same mix-up can go the other way
and show A B's answer rate.
Fix: pass `n.organizationId` from the scan loop into `computeAnswerRate7d` and drop the lookup.

**2. Medium today, High once CAL-037 is fixed: a marketing campaign can be sent from another organisation's domain.** `services/notification-service/src/routes/emailMarketing.ts:67` accepts any `fromEmail`, and `src/workers/emailCampaignWorker.ts:197-202`
sends with it. Nothing checks that the domain is the organisation's own verified one. The worker uses the platform's `RESEND_API_KEY`, the same secret name that registers the tenants' cold-email domains (`src/lib/resendClient.ts:43`).
*Run:* A created a campaign from `B Ltd <billing@b.test>`, where `b.test` is B's domain. The API answered 201, and the worker handed that sender to Resend (stand-in) and stored `SENT`.
*Scenario:* A sends phishing that passes B's SPF and DKIM, and B's domain takes the complaints. The same goes for any Callora domain verified in that Resend account. Today `/send` uses the job ID `dispatch:<id>` (`emailMarketing.ts:269`), which BullMQ
refuses (CAL-037), so fixing CAL-037 opens this. I could not check that Resend accepts it, or that both paths have the same key in production.
Fix: on create, on update and again in the worker, require the address's domain to be a verified `ColdEmailDomain` of the organisation, or always send from a platform address with the tenant's address as reply-to. Do it before or with CAL-037.

## Findings from this change
**3. Low: an empty edit of one's own record now answers 404.** `services/crm-service/src/routes/deals.ts:82`, `tasks.ts:77`, `services/notification-service/src/routes/coldEmailSequences.ts:246` and `outreachSequences.ts:173` treat a count of 0 as "not found", but Prisma's
`updateMany` returns 0 when there is nothing to change. *Run:* PATCH `{}` on A's own deal, task and both kinds of step gives 404; before, by reading, it was a success. The same happens when a body holds only fields the route ignores, such as `contactId` on a deal.
Nothing leaks or is lost, and the deal board always sends a stage. Fix: look the record up with the organisation first, or answer 400 to an empty edit.

**4. Low: `isAnotherOrgsNumber` compares exact text.** `services/calling-service/src/routes/callConfig.ts:504-505,519-528`. *Run:* B's Vapi ID in capitals, or with a space in front, was accepted for A with 201. If Vapi treats those as the same ID, A dials from B's
number. A must already know B's ID, and I found it shown only on admin pages. I could not check what Vapi does. Fix: require a lower-case UUID in the schema (`trim().toLowerCase()`, then `uuid()`).

**5. Low: the plan's clean-up list misses two links.** Add `Lead.campaignId` against `Campaign.organizationId`, which `/internal/scrape` could store before this change, and `CoachingDigest.userId` against `User.organizationId`. A wrongly linked lead still shows in the campaign's detail
and figures for the organisation that owns the campaign. The existing backlog item for stored wrong links should name both.

## Other points checked
- **Completeness.** I searched every service for Prisma calls whose `where` has no organisation, and read the tenant ones. Apart from findings 1 and 2 they use an ID from a record already looked up with the organisation, a signed value (webhook, tracking link, OAuth state), or a stored link.
- **Stored links.** `callTools.ts:590` updates a contact by `lead.contactId` alone. I found no code that writes `Lead.contactId`, so a tenant can't choose it.
- **Body handling.** `validateBody` replaces the body with the parsed result, so a spread body can't carry `organizationId`. The crm routes have no schema for IDs, but `ownsReferences` refuses anything that isn't a string.
- **Fail closed.** The session check requires a non-empty `organizationId` that matches the user's row, so the filters can't become empty. A database error in a check stops the write.
- **404s.** Foreign and missing IDs get the same answer in the changed routes. Local-presence is different by design: 404 for a number recorded elsewhere and 201 for an unknown one, which only confirms an ID the caller already has.
- **Empty strings.** `""` as a deal's `assignedToId` or a task's `leadId` gives 404. I found no frontend code that sends it. GoHighLevel sync writes directly and doesn't pass through the changed routes.
- **Races.** Records don't move between organisations, so a gap between check and write gives nothing.
- **Raw SQL.** The raw queries I read pass values as parameters.
- **The static test** (`tests/tenant-writes.test.ts`) reads route files only. It doesn't cover workers and services, where findings 1 and 2 have their effect.
- **Already on the backlog:** internal routes without a login (CAL-082), `handleSendFollowup` skipping quota, unknown Vapi IDs accepted, and wrong links already stored.

## Not checked
- Whether Vapi accepts a changed form of an ID, and whether Resend accepts another tenant's domain.
- With real Redis or BullMQ, or under concurrent requests.
- Platform-service routes in full. I confirmed that each `/api/platform` router requires a platform login, except the login route itself, but did not review their logic.
- The build and the full test suite, which the coordinator ran.

## Summary for the human
This change does what it set out to do: with a real database and two organisations, one could no longer link, change or delete the other's records through any route it covers, and normal use kept working apart from empty edits. It is safe to merge from a security point of view. The search
turned up two older gaps that should be fixed before go-live. A customer can type another customer's phone number and get it paused, and a customer can write another customer's address as the sender of a marketing campaign. The second is held back today only by an unrelated bug (CAL-037), so fix it
before or together with that bug.

## After the review (main session)

Fixed before merge, with tests: 1 (the daily check uses the number's own organisation) and 4 (IDs are trimmed and lower-cased before they are compared and stored). Finding 2 is CAL-119 and blocks CAL-037. Findings 3 and 5 are in CAL-120.
