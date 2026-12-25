# CAL-126 + CAL-042 — Sender domains become verified, and stay stopped when stopped

needs-approval: yes, this makes new email and calls possible (Q1); Q2 to Q5 are product and legal decisions · type: bug, compliance ·
owner: architect, then backend-dev, frontend-dev, qa · services: notification, frontend · migration: none · new dependency: none

## Spec

**Problem.** Two faults in the status of a sender domain.
1. **A domain can't become verified** (CAL-126). Our verify button reads a result that Resend's verify call doesn't return, and pressing it on
   a working domain takes it out of use.
2. **A bounce or complaint can undo a stop** (CAL-042). The penalty sets `COOLDOWN` whatever the status, and `COOLDOWN` later becomes
   `WARMING` by itself, which sends. That lifts an operator's suspension, or skips DNS verification.

**User story.** As a customer, once my DNS records are right, my domain is verified and stays so while they are. As the operator, a domain I
suspended stays suspended until I lift it, and no domain sends without verification.

**"Verified"** below means that our last successful read of the domain from Resend said `verified`.

### What happens today
Read from the code at `origin/main` (ff74f66). Paths are under `services/notification-service/src/`. Nothing was run.

| # | Fault | Where |
|---|---|---|
| 1 | Verify takes `status` and `records` from the verify call. By the installed SDK's types (resend 6.12.2) that call returns only `object` and `id`, so every press counts as not verified and writes `VERIFYING` | `routes/coldEmailDomains.ts:152-182`, `routes/coldEmailAdmin.ts:160-192`, `lib/resendClient.ts:109-113` |
| 2 | Only `PENDING_DNS` can become `WARMING`. A `VERIFYING` domain stays there even with a "verified" answer | `coldEmailDomains.ts:177-182`, `coldEmailAdmin.ts:187-192` |
| 3 | "Not verified" overwrites any status. A customer's press on a `SUSPENDED` or `COOLDOWN` domain lifts the stop to `VERIFYING`. With faults 1 and 2 alone fixed, two presses could lift a suspension | same lines |
| 4 | The bounce or complaint penalty writes `COOLDOWN` whatever the status | `lib/coldSendEvents.ts:165-173` |
| 5 | An expired `COOLDOWN` becomes `WARMING` with no look at whether the domain was ever verified | `workers/coldWarmupWorker.ts:120-135` |
| 6 | The daily job writes from rows it read earlier, without checking the status again, so it can overwrite a suspension saved meanwhile. The verify routes do the same after the Resend call | `coldWarmupWorker.ts:91-116`, `:125-134`, `:139-155`; `coldEmailDomains.ts:184-195` |
| 7 | An operator can set any status, including `ACTIVE` on a domain never verified. No audit row is written (CLAUDE.md rule 7) | `coldEmailAdmin.ts:218-260` |
| 8 | Senders are picked by status alone; the DNS flags are never read | `lib/senderPool.ts:64-69`, `lib/senderAddress.ts:9,23-29` |
| 9 | Nothing reads DNS again unless someone presses verify, so a customer who loses a domain keeps `ACTIVE` | `coldWarmupWorker.ts` |
| 10 | `dmarcVerified` is a copy of Resend's overall status. The installed types list no DMARC record, so we never check DMARC or show the customer one | `coldEmailDomains.ts:164-175` |
| 11 | The page says "Verified — Resend status: ..." whatever the result | `frontend/src/app/(dashboard)/cold-email/domains/[id]/DomainActions.tsx:18` |
| 12 | A customer's responses can hold Resend's error body, and the operator's `notes` | `coldEmailDomains.ts:81-85`, `:136`, `:157-159`, `:119`, `:139` |

Tenant scoping is right today: every customer route filters on the organisation from the login, and pool domains have none
(`coldEmailDomains.ts:114-115`, `:124-126`, `:144-146`, `:218-220`, `:272-274`). The pool routes need the operator's token. There is no
operator page: an operator uses the API.

### Domain statuses and transitions
`PENDING_DNS` registered, DNS not checked · `VERIFYING` checked and not verified · `WARMING` verified, limit rising · `ACTIVE` verified, full
limit · `COOLDOWN` stopped for a time after bounces, complaints or a bad reputation · `SUSPENDED` stopped by an operator. Only `WARMING` and
`ACTIVE` send.

**Writers today:** *Create* (both register routes) · *Verify* (customer, or operator for any domain) · *Patch* (operator, any status to any) ·
*Ramp*, *Restore*, *Postmaster* (daily job) · *Penalty* (Resend bounce or complaint event). Nothing else writes the status.

| From | To | Who or what today | Should it be allowed |
|---|---|---|---|
| new | `PENDING_DNS` | Create | Yes |
| `PENDING_DNS` | `VERIFYING` | Verify (every press); Patch | Yes: a check that finds it not verified |
| `PENDING_DNS` | `WARMING` | Verify, in the code only (never happens, fault 1); Patch | Yes, only when verified |
| `PENDING_DNS` | `ACTIVE` | Patch | **No** |
| `PENDING_DNS` | `COOLDOWN` | Penalty; Patch | **No** |
| `PENDING_DNS` | `SUSPENDED` | Patch | Yes, operator |
| `VERIFYING` | `PENDING_DNS` | Patch | Yes, operator |
| `VERIFYING` | `WARMING` | Patch only | Yes: a check that finds it verified. **Missing today** |
| `VERIFYING` | `ACTIVE` | Patch | **No** |
| `VERIFYING` | `COOLDOWN` | Penalty; Patch | **No** |
| `VERIFYING` | `SUSPENDED` | Patch | Yes, operator |
| `WARMING` | `PENDING_DNS` | Patch | Yes, operator |
| `WARMING` | `VERIFYING` | Verify (every press); Patch | Only when a check finds it not verified, or operator |
| `WARMING` | `ACTIVE` | Ramp; Patch | Yes, when verified |
| `WARMING` | `COOLDOWN` | Penalty; Postmaster; Patch | Yes |
| `WARMING` | `SUSPENDED` | Patch | Yes, operator |
| `ACTIVE` | `PENDING_DNS` | Patch | Yes, operator |
| `ACTIVE` | `VERIFYING` | Verify (every press); Patch | Only when a check finds it not verified, or operator |
| `ACTIVE` | `WARMING` | Patch | Yes, operator |
| `ACTIVE` | `COOLDOWN` | Penalty; Postmaster; Patch | Yes |
| `ACTIVE` | `SUSPENDED` | Patch | Yes, operator |
| `COOLDOWN` | `PENDING_DNS` | Patch | Yes, operator |
| `COOLDOWN` | `VERIFYING` | Verify (every press); Patch | Only at the end of the cooldown, if not verified, or operator |
| `COOLDOWN` | `WARMING` | Restore; Patch | At the end of the cooldown or by an operator, only when verified |
| `COOLDOWN` | `ACTIVE` | Patch | Operator, only when verified |
| `COOLDOWN` | `SUSPENDED` | Patch | Yes, operator |
| `SUSPENDED` | `PENDING_DNS` | Patch | Yes, operator |
| `SUSPENDED` | `VERIFYING` | Verify (**a customer can**); Patch | Operator only |
| `SUSPENDED` | `WARMING` | Patch; Restore if the suspension lands during the job | Operator only, when verified |
| `SUSPENDED` | `ACTIVE` | Patch; Ramp if the suspension lands during the job | Operator only, when verified |
| `SUSPENDED` | `COOLDOWN` | Penalty; Postmaster if during the job; Patch | Operator only, when verified |

### What starts being possible

| Email or call | Today | After the verification fix |
|---|---|---|
| **Cold sequences** | Only from a domain an operator forced to `WARMING` or `ACTIVE` by Patch | From a customer's own verified domain, and from a pool domain the operator verifies |
| **Outreach email steps** | As cold sequences | As cold sequences |
| **Outreach call steps after an email step** | Not reached: the recipient is retried at the email step every 5 minutes | **Reached, so new calls** |
| **AI opener, usage and Stripe overage for those emails** | None | **New cost and charges** |
| **Marketing campaigns** | Can't send | Still can't send: BullMQ rejects their job ids (CAL-037) |
| Automations, test sends, the AI's follow-up email, our own email | From our fixed address, no domain needed | No change |

- **Waiting mail goes out by itself.** A sequence can be launched with no usable sender. Its recipients are put off 30 minutes at a time
  (`workers/coldSendWorker.ts:149-157`), outreach ones 5 (`workers/outreachOrchestratorWorker.ts:232-240`). The first usable sender takes them.
  A customer's domain also needs a sender mailbox; one pool domain serves **every** customer (`senderPool.ts:128-135`).
- **Campaigns are off by accident, not by a switch.** D-012 asks for them to stay off with a clear message; neither exists. A verified domain
  lets a customer get further: Send or Schedule saves `SENDING` or `SCHEDULED`, then fails on the job id and shows a BullMQ error
  (`routes/emailMarketing.ts:284-299`, `:322-338`). No mail goes out.
- **The fix can be merged without starting mail only with a switch.** Merging deploys nothing (D-001), but the code itself would let cold
  mail go as soon as it runs with a Resend key. That matters now: Resend's events don't reach production (CAL-030), so bounces and complaints
  would not be recorded, and the cold footer's postal address looks like a placeholder (Q2). See Q1.

### Acceptance criteria
Tests use a stand-in for Resend whose verify call returns only an ID, as the SDK's types say.

**Verification**
1. After verify, the status and DNS flags come from reading the domain, never from the verify call's reply. With a read of `verified`, a
   `PENDING_DNS` or `VERIFYING` domain becomes `WARMING`, with `warmupStartedAt` set. Customer and operator routes.
2. With any other answer, a `PENDING_DNS` domain becomes `VERIFYING` and a `VERIFYING` one stays. A later press that reads `verified` makes it `WARMING`.
3. Verify on a domain that Resend already reports `verified` sends Resend no verify request. A `WARMING` or `ACTIVE` domain keeps its status,
   daily limit and `warmupStartedAt`.
4. If Resend can't be read (network, 429, 5xx, rejected key), nothing changes and the caller gets a fixed message.
5. Once a day each `WARMING` and `ACTIVE` domain is read. Not verified, or gone at Resend: `VERIFYING`. Unreadable: unchanged. One failure
   doesn't stop the rest. `VERIFYING` domains that read `verified` become `WARMING` (Q3). `PENDING_DNS` is left alone.
6. For `COOLDOWN` and `SUSPENDED` domains, checks change the DNS flags and check time only.

**Stops**
7. A penalty always lowers the score, never below 0. Under 50: `WARMING` and `ACTIVE` become `COOLDOWN` for 24 hours, `COOLDOWN` is extended,
   and `PENDING_DNS`, `VERIFYING` and `SUSPENDED` keep their status and `cooldownUntil`.
8. An expired `COOLDOWN` becomes `WARMING` only if verified, otherwise `VERIFYING`. Its limit is halved as today.
9. No customer request, Resend event or job changes a `SUSPENDED` status. Only the operator's Patch does.
10. A customer's verify on a `COOLDOWN` domain changes neither status nor `cooldownUntil`.
11. A status written by a verify route or a job applies only if the status is still the one it read. A suspension saved during a Resend call or
    during the daily job stays.
12. Patch to `WARMING`, `ACTIVE` or `COOLDOWN` on a domain that isn't verified answers 409 and changes nothing. `SUSPENDED` is always accepted.
    A `COOLDOWN` always has an end time.
13. No sender is picked, including a recipient's earlier one, and no campaign passes its sender check, unless the domain is `WARMING` or
    `ACTIVE` **and** all its DNS flags are true.

**Isolation, record and pages**
14. Customer B gets 404 for reading, verifying and adding a sender on A's domain and on a pool domain, and Resend is not called. B's list holds
    only B's domains. A check writes only the row it read.
15. Customer responses hold no operator `notes` and no text from Resend's errors.
16. Each status change writes one audit row with domain, old and new status, and cause (customer, operator or job). No change, no row.
17. After Verify the page says which happened: verified, still waiting for DNS, cooling down, or suspended. It says "verified" only if it is.
    Manual, with a stand-in for each.
18. The domain page shows when a cooldown ends, and that a suspended domain can only be lifted by us. Manual.

**Nothing starts by itself** (if Q1 is accepted)
19. With cold sending off, which is the default: no cold or outreach email reaches Resend; no usage, spend-cap reservation, charge or Gemini
    opener is added; launching or resuming a cold sequence, or an outreach sequence with an email step, answers with a clear message and
    changes nothing; a running sequence with a due email becomes `PAUSED` with an audit row. Call-only outreach runs as today.
20. After it is switched on, nothing paused by 19 sends or dials until a user presses Resume.
21. Campaign Send, Schedule and Resume answer "Email campaigns aren't available yet" and change nothing, until CAL-037 and CAL-127 are done.

**General**
22. No migration, no new dependency, no test reaches the network. Typecheck and `npm run test:all` pass.

**Delivery.** Three PRs: (a) stops: 7 to 16; (b) switch: 19 to 21; (c) verification: 1 to 6, 17, 18. 22 applies to each. (a) and (b) only
narrow what can happen. (c) goes in after both and needs approval. Rows that (c) introduces are covered by 9 to 11 and 16 there too.
Include CAL-046 (stale score writes) in (a): it is the same lines.

**Out of scope:** switching campaigns or automations on (CAL-037, CAL-127, CAL-128, CAL-129), our own domain names, deleting and releasing
domains (CAL-130), webhook delivery (CAL-030), event ordering (CAL-044), publishing or checking DMARC, an operator page.

### Open questions for Kavinda

| # | Question | Recommendation | Until answered |
|---|---|---|---|
| Q1 | How do we keep cold and outreach email off once domains can be verified? | A non-secret setting on notification-service, off unless set (criteria 19 to 21). Switch it on after CAL-030, CAL-053, CAL-054, CAL-057, CAL-115 and Q2. devops adds it to the compose files then | Don't merge (c) |
| Q2 | Every customer's cold email ends "Callora — Redot Global, 25 Outreach Way, Wilmington, DE 19801" (`lib/coldEmailRender.ts:120`). Is that a real address, and is ours the right one? CASL and CAN-SPAM ask for the sender's | Get legal advice. Expect to require each customer's own postal address before they can launch (a new item, with a migration). Same answer for CAL-127 | Cold sending stays off |
| Q3 | May the daily check move a `VERIFYING` domain to `WARMING`, so waiting mail starts with no press? | Yes: the customer asked by pressing Verify, and a short DNS fault then heals itself. Never for `COOLDOWN` beyond its end, or `SUSPENDED` | Yes, sending being off |
| Q4 | A customer's mail falls back to our pool domains when theirs can't send, **also when we suspended theirs** (`senderPool.ts:128-135`). Keep that? | No fallback for an organisation that has a suspended domain: their cold mail waits. Keep it for domains still verifying or full. Add to (a) | Fallback stays; sending is off |
| Q5 | A suspended customer can register a subdomain of the suspended domain and verify it. Stop that? | Yes, within CAL-130, which must also keep a customer from deleting a suspended domain and registering it again | Not stopped. The operator suspends the new one too |

### Not verified
No code was run and Resend was not called. Unknown:
- what the verify call really returns, and whether asking to verify a verified domain sets it back to pending (criterion 3 avoids asking);
- what a read shows after DNS records are removed, how soon, and what `temporary_failure` means. Only `verified` counts here, so
  `partially_verified` doesn't either;
- whether Resend itself refuses mail from an unverified domain, its limits on these calls, and whether our key may make them.

Check these with a real test domain before cold sending is switched on.

## Log
- 2026-12-25 product-owner: spec written from a read of the code; no technical plan yet
