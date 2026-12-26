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

## Technical plan
Read against `origin/main` (ff74f66). Paths are under `services/notification-service/src/` unless they start with another folder. Nothing was run.

**Decided by the main session for this plan:** Q1 yes (a switch, off unless set). Q4 yes, in PR (a), as criterion 23. Q2 is CAL-140 and Q5 is
CAL-130, both out of scope. (a) and (b) can be merged; (c) is built and waits for Kavinda.

**Criterion 23 (new, PR a).** While a customer has a `SUSPENDED` domain, none of their cold or outreach email leaves from a pool domain, not even for a
recipient who had a pool sender before. It waits at the same step, with nothing stored or charged. Their other usable domains still send. Other customers aren't affected.

### 1. What the code says differently from the spec

| Spec | Code | Plan |
|---|---|---|
| Outreach calls after an email step are "not reached" today | A recipient **without an email address** skips the email step and is called (`workers/outreachOrchestratorWorker.ts:177-185`, `:256`) | With the switch off the whole sequence is paused, so these calls stop too |
| 19: a running sequence "with a due email" is paused | One whose next email is due tomorrow would then start by itself once the switch is on, against 20 | Pause **every** running cold sequence and every running outreach sequence that has an email step, due or not. CAL-124 chose the same |
| 5 and 6: no daily read of a `COOLDOWN` domain | 8 would then decide on DNS flags as old as the cooldown | Also read a `COOLDOWN` domain whose time is up, just before it is restored. Flags only |
| 7: "`COOLDOWN` is extended" | Writing now + 24 hours would shorten a longer stop set by the operator | Keep the later of the two |
| 21: a message for campaigns | The CAL-037 spec has the same criterion (its 10) with the code `email_campaigns_unavailable` | Build it here with that code; CAL-037 drops its own |
| `temporary_failure` is a possible answer | The installed SDK lists `partially_verified` and `partially_failed` instead; our own type has `temporary_failure` | Only `verified` counts, so all are handled |

**After (a), no cold email can leave at all until (c).** The DNS flags are `false` wherever the verify call returned only an ID, and (a) requires them. That
includes domains an operator forced to `ACTIVE`; Patch to a sending status answers 409. This is the narrowing we want.

### 2. PR (a): stops and audit

**New `lib/domainStatus.ts`**, the only place that changes a domain's status after it is created:
```ts
export const VERIFIED = { spfVerified: true, dkimVerified: true, dmarcVerified: true } as const; // a filter; `isVerified(row)` is the same test
export async function changeDomain(
  read: { id; domain; organizationId; status },   // the row the decision was made from
  to: ColdEmailDomainStatus, data, by: "customer" | "operator" | "job" | "event", opts?: { userId?; where? }
): Promise<boolean>
```
One `updateMany` with `where: { ...opts.where, id, organizationId: read.organizationId, status: read.status }` (`null` for a pool domain). Count 0: return `false`, write nothing.
Count 1 and a new status: one audit row `COLD_DOMAIN_STATUS_CHANGE`, metadata `{ domain, from, to, cause }`, never `notes`. The audit write is caught and logged, as in `pauseBlockedOrgs.ts`.
Actor: customer `TENANT_USER` with the user id; operator `PLATFORM_USER` with `cold-email-admin` (the shared token names nobody); job and event `SYSTEM`.

| Writer | Change | Extra filter besides the status |
|---|---|---|
| Penalty, `lib/coldSendEvents.ts:158-175` | See below | row is locked by the decrement |
| Ramp, `workers/coldWarmupWorker.ts:98-116` | cap, and `WARMING` to `ACTIVE` | `VERIFIED`, and the cap it was computed from |
| Restore, `:120-135` | verified: `WARMING`, else `VERIFYING`; cap halved as today | `cooldownUntil: { lte: now }`, so an extension saved meanwhile stays; `VERIFIED` for `WARMING` |
| Postmaster and SNDS, `:144-175`, `:189-204` | `COOLDOWN`, or halved cap | the cap, for a halving |
| Verify, both routes | from `PENDING_DNS`, `VERIFYING`, `WARMING`, `ACTIVE` only; `COOLDOWN` and `SUSPENDED` get flags and check time | none |
| Patch, `routes/coldEmailAdmin.ts:237-260` | See below | `VERIFIED` for `WARMING`, `ACTIVE`, `COOLDOWN` |

- **Penalty.** Keep the first `update` (decrement): it locks the row and returns the current status, inside the transaction. Then one `tx.coldEmailDomain.updateMany` on `{ id, status: after.status }`, only if
  needed: score clamped at 0 for every status; under 50 and `WARMING`, `ACTIVE` or `COOLDOWN`: `COOLDOWN` until the later of the stored time and now + 24 hours. Write the audit row after the commit, so
  that a failed audit can't undo a stop.
- **Scores in the daily job (CAL-046).** `increment` or a negative `increment`, never a value read earlier, then a second `updateMany` that clamps to 0 or 100, both in one `$transaction([...])`.
- **Patch.** Read, check, `changeDomain`; if the status changed in between, read again and repeat, at most three times, then 409 `status_changed`. So a suspension wins against a job. 409 `domain_not_verified` as in 12. If the result is `COOLDOWN` without an end
  time, set now + 24 hours. Going to `WARMING` or `ACTIVE` clears `cooldownUntil` unless the body sets it, or the domain would look active and not send. Only a missing row is 404; today every error is.
- **Senders.** `domainSendable` (`lib/senderPool.ts:64`) and `ownsSenderAddress` with `verified` (`lib/senderAddress.ts:23`) also need all three flags.
- **Criterion 23**, in `allocateSender`: the stored sender is used only if its domain belongs to this customer, or is a pool domain and the pool is allowed. The pool is allowed if the customer has no `SUSPENDED` domain: one `findFirst`, made only when a pool sender would be used. It covers cold and outreach, which
  both call this function. If the lookup fails, nothing is sent. The callers already put the recipient off by 30 or 5 minutes, before any charge.
- **Customer responses** (`routes/coldEmailDomains.ts`): a `forCustomer(row)` that leaves out `notes`, on create, list, detail and verify. Errors from Resend become a fixed code and message without `body`; the reason goes to the log through `describeVendorError`. Catch network errors too: Express 4 doesn't.

### 3. PR (b): the switch
**`COLD_EMAIL_SENDING_ENABLED`** on notification-service. Only the exact value `true` means on. Not a secret, so `process.env`, read at each use by `coldSendingEnabled()` in a new `lib/coldSending.ts`. No compose file passes it to the container, so production is off;
devops adds it when we switch on.

| Read in | When off |
|---|---|
| `coldSequenceTick` and `outreachTick`, right after `pauseBlockedOrgs()` | `pauseColdWork()` (below). The cold tick then ends |
| `outreachTick`, first line of the `EMAIL` branch, **before** the window check and the "no email address" skip | Pause this sequence and go to the next recipient. For a step added between the pause and the scan |
| `coldSendDispatch`, next to `isOrgBlocked` | Pause the sequence and end the job. For jobs queued before |
| `dispatchAdhocColdSend`, first line | `{ ok: false, error: "cold_email_off" }`, before sender, spend cap, meter and opener |
| Cold launch and resume; outreach launch and resume if the sequence has an `EMAIL` step | After the 404 check, before anything else: 409 `cold_email_off` |

These two senders are the only callers of `sendResendEmail`. A source test requires every caller of it to call `coldSendingEnabled(`, so a new one can't forget it.

**`pauseColdWork()`**: `RUNNING` cold sequences except the hidden `__outreach_shadow__` ones, and `RUNNING` outreach sequences with `steps: { some: { kind: "EMAIL" } }`. It reuses `pauseColdSequence` and `pauseOutreachSequence` from
`lib/pauseBlockedOrgs.ts` (export the second), with the audit action as a parameter: `WORK_PAUSED_COLD_EMAIL_OFF`. If it throws, the tick ends without sending or dialling.

- **Waiting work isn't lost or repeated.** Recipients keep their status, step and time. No `ColdSend` row, no `SKIPPED` or `FAILED`. The tick reads only `RUNNING` sequences, so nothing is queued again each minute, and a job that ends frees its id (`removeOnComplete: true`, CAL-124). After switch-on and Resume, each
  waiting step goes out once, within the usual window and caps.
- **Calls.** In a sequence with an email step, no step runs while email is off, calls before the email included. Launch refuses the same sequences, so the rule is one sentence for the customer. **Sequences with only calls, or calls and waits, start and run as today.**
- **What the customer sees.** The sequence shows as paused. Launch or Resume says: "Cold email isn't available yet. Sequences with an email step can't start." Don't suggest deleting the email step: see follow-up 1.
- **Campaigns (21).** New `middleware/campaignsUnavailable.ts`: 409 `email_campaigns_unavailable`, "Email campaigns aren't available yet". First on send, schedule and resume in `routes/emailMarketing.ts`, before the rate limit. A constant in code, not a setting, so nobody can switch campaigns on before CAL-127. The handlers behind it
  stay unchanged for CAL-037, and their tests replace the middleware with a mock.
- **Frontend.** Next.js hides thrown messages in production, so move `explained` from `actions/email-marketing.ts:21` to `lib/explained.ts` and use it for cold and outreach launch and resume, and campaign resume. The buttons show `explanation` when it is returned.

### 4. PR (c): verification and daily check
**`lib/resendClient.ts`**: `verifyResendDomain` returns only `{ id }`; status type as in the SDK; the two domain reads and the verify call get a 4 second timeout, since the frontend gives up after 15. No timeout on `/emails`, where it would make a sent email look unsent (CAL-081).

**`lib/domainCheck.ts`** (new), used by both verify routes and the job:
- `applyDomainRead(row, remote | "gone", by)`: `verified` sets all three flags. Otherwise `spfVerified` and `dkimVerified` are true if every record of that kind is verified, and `dmarcVerified` is false, so the three together mean exactly "Resend said verified". Status by the table below, through `changeDomain`. Always sets `lastVerifiedAt`.
- `verifyNow(row, by)`: read; if not verified, ask Resend to verify, then read again. If any of these fails: 502 with a fixed message, nothing written.

| Status when read | `verified` | Anything else, or gone (404) |
|---|---|---|
| `PENDING_DNS`, `VERIFYING` | `WARMING`, `warmupStartedAt` if empty | `VERIFYING` |
| `WARMING`, `ACTIVE` | same; cap and `warmupStartedAt` unchanged | `VERIFYING` |
| `COOLDOWN`, `SUSPENDED` | same, flags only | same, flags only |

- **Routes** answer `{ domain, outcome, dnsRecords }`, with `outcome` one of `verified`, `waiting`, `cooldown`, `suspended`, taken from the row read again after the write. If the status changed during the Resend call, nothing was written and the answer shows the new status.
- **Daily job**: load the `WARMING` list for the ramp first, then check `WARMING`, `ACTIVE`, `VERIFYING` and expired `COOLDOWN` domains one at a time with a one second pause, each in its own `try`. Then ramp, restore, Postmaster, SNDS as today. So the ramp and restore use fresh flags, and a domain verified today isn't ramped today.
  Only a 404 means gone; any other failure changes nothing.
- **Frontend** (17, 18): message per `outcome`; the end of a cooldown; for a suspended domain "Only Callora can lift this. Your cold email waits until then." Drop "DMARC" from the status line, since we never check it.

### 5. Changes by owner

| # | PR | Owner | Files |
|---|---|---|---|
| 1 | a | backend-dev, notification | `lib/domainStatus.ts` (new), `lib/{coldSendEvents,senderPool,senderAddress}.ts`, `workers/coldWarmupWorker.ts`, `routes/{coldEmailDomains,coldEmailAdmin}.ts` |
| 2 | b | backend-dev, notification | `lib/coldSending.ts`, `middleware/campaignsUnavailable.ts` (new), `lib/pauseBlockedOrgs.ts`, `workers/{coldSequenceTickWorker,coldSendWorker,coldSendAdhoc,outreachOrchestratorWorker}.ts`, `routes/{coldEmailSequences,outreachSequences,emailMarketing}.ts` |
| 3 | b | frontend-dev | `lib/explained.ts` (new), `app/actions/{email-marketing,cold-email,outreach}.ts`, `cold-email/sequences/[id]/SequenceControls.tsx`, `outreach/[id]/OutreachControls.tsx`, `email-marketing/campaigns/[id]/client.tsx` |
| 4 | c | backend-dev, notification | `lib/domainCheck.ts` (new), `lib/resendClient.ts`, `workers/coldWarmupWorker.ts`, the two domain routes |
| 5 | c | frontend-dev | `cold-email/domains/[id]/{DomainActions,page}.tsx` |
| 6 | each | qa | tests below, `tests/_helpers/fake-org-db.ts` (relation `outreachSequence.steps`), `__tests__/helpers/fakePrisma.ts` (`auditLog`) |
| 7 | each | security-reviewer | `docs/reviews/CAL-126-security.md`, one section per PR |

**Order.** 1 and 2 with 3 share no source file (qa's changes to `orgBlocked.test.ts` do overlap), so (a) and (b) run in parallel and merge in either order. 4 and 5 start from `main` after (a); (c) is merged after both and Kavinda's yes. qa works beside each task.

**CAL-081** changes `coldSendWorker`, `coldSendAdhoc` and the orchestrator. We add one short block to the first two and two to the third, and leave `workers/index.ts`, `queue.ts`, the charge, the send and the step advance alone. Whichever merges second keeps the switch check before the claim. CAL-131 (built) shares only test files.

**Schema:** none. **Shared package:** untouched.

### 6. Cross-cutting checks
- **Tenant scoping:** routes look rows up with the organisation from the login; every write repeats it. The pool lookup in 23 uses the id from our own sequence row.
- **`getSecret()`:** unchanged. The switch isn't a secret.
- **Quota and spend cap:** same order; the switch and the sender choice come before both.
- **Suppression, calling checks:** none removed. Replies, opt-outs, bounces and complaints are processed while email is off.
- **Webhook signatures:** unchanged. **Audit:** every status change and every pause.

### 7. Tests required (qa)
Real routes and workers on `fake-org-db`, as in `orgBlocked.test.ts`. Its `after(model, op)` hook makes the races.

| Criteria | Cases |
|---|---|
| 7 | Bounce and complaint for all six statuses, scores 51 and 5. A longer operator cooldown stays. `cooldownUntil` of the three others unchanged |
| 8, 11 | Restore with and without flags. A suspension saved after the read in each step of the job, and during the Resend call of both verify routes: stays, no audit row. A cooldown extended between read and restore: stays |
| 9, 10 | Customer verify, pool verify, bounce and the job on `SUSPENDED`: unchanged. Customer verify on `COOLDOWN`: status and end time unchanged |
| 12 | Patch, every target status, verified and not. `COOLDOWN` without a time gets one; `cooldownUntil: null` on a `COOLDOWN` too. A status change during a Patch to `SUSPENDED`: suspended |
| 13 | Each flag false in turn: no sender, no sticky sender, campaign check refuses |
| 14 | B on A's domain and on a pool domain, for read, verify and add sender: 404, no Resend request, no write. A penalty or check on A's domain leaves B's row unchanged |
| 15 | Canary text in `notes` and in Resend's error, for every customer route, with a network error too |
| 16 | One row per change with the right cause; none without a change; a failed audit write doesn't undo the stop |
| CAL-046 | A penalty saved during the job isn't overwritten; score stays within 0 and 100 |
| 23 | Suspended domain with a usable pool: no send, no `ColdSend`, no charge, for cold, outreach and a recipient with a pool sender. Their second, verified domain sends. After the lift it goes out once. **Customer B still uses the pool** |
| 19 | Switch unset, empty, `false`, `1`, `TRUE`: all off. Both ticks, a queued job, the adhoc sender and the four routes: no Resend, Gemini, billing or calling request, recipients unchanged, one audit row after two ticks, nothing queued. An outreach recipient without an email address isn't called. Next step tomorrow: paused too. **Call-only outreach launches and dials.** Another customer's sequence on launch or resume: still 404 |
| 20 | Then on: two ticks send and dial nothing; after Resume, each person once |
| 21 | Three routes: 409, row unchanged, nothing queued |
| 1 to 4 | Stand-in whose verify call returns only an ID. `PENDING_DNS` and `VERIFYING` to `WARMING`; pending first, verified on the next press; verified: no verify request; 401, 429, 500, timeout and network error at each of the three calls: 502, row unchanged |
| 5, 6 | Each status with verified, pending, `partially_verified`, 404 and 500; the second of three fails, the third is still checked; `PENDING_DNS` and `SUSPENDED` not read |
| 22 | Source tests: callers of `sendResendEmail`; no `coldEmailDomain` write that sets `status` outside `domainStatus.ts`, `coldSendEvents.ts` and create |

**Existing tests to change:** `orgBlocked`, `orgDeletion`, `coldSendReplyTo` and `coldSendSuppression` set the switch to `true`; seeded sending domains in `orgBlocked`, `orgDeletion` and `senderAddress` need the three flags; `orgBlocked` and `senderAddress` mock the campaign middleware for resume; `resendWebhook.test.ts:591` fails the second domain write, now an `updateMany`.
17, 18 and the button messages are manual: the frontend has no test setup.

### 8. Risks and rollback
- **Switching on.** Deploy with the switch off first and let one tick run, so that every old sequence is paused. If the first start is with the switch on, sequences still `RUNNING` send at once. Belongs in the go-live runbook with Q1's list.
- **Lifting a suspension starts waiting mail by itself** (23), when the switch is on. The lift is a deliberate act by the operator. Before it, press Verify, because a suspended domain isn't checked daily and its flags may be old.
- **A customer with one retired domain never gets the pool.** The schema also uses `SUSPENDED` for "permanently retired", and nothing deletes a domain until CAL-130. The operator can only lift it.
- **Many waiting recipients of one customer take places in the tick** (250 a minute, each due again after 30 minutes). True today for anyone without a sender.
- **An email already past its checks goes out** if the suspension is saved in the seconds before the request.
- **A wrong Resend key** answers 401 or 403, we expect, so nothing changes. A key of another Resend account may answer 404 for every domain, which moves them all to `VERIFYING`. That stops mail and never starts it.
- **Rollback:** revert the PR; no data changes shape. Reverting (a) brings back the undone suspensions. Reverting (b) after (c) lets cold email start, so revert (c) first. Paused sequences stay paused.

### 9. Needs a real test domain at Resend
Before the switch is set. Nothing before that depends on them, because the tests use a stand-in.
1. Verify returns only an ID, and what the read right after it shows (we expect `pending`, so a second press or the daily check finishes it).
2. After a DNS record is removed: which status, and how soon. If Resend keeps saying `verified`, criterion 5 doesn't detect a lost domain.
3. Whether asking to verify resets a verified domain, and whether a short DNS fault reads as something other than `verified`, which would stop a good domain until the next check.
4. A deleted domain reads as 404, and a key without domain access as 401 or 403, not 404.
5. Record names (`SPF`, `DKIM`) and their status values, and whether tracking or receiving records can keep a domain from `verified`.
6. The request limit, against one check a second plus presses. Whether our key may read and verify domains.
7. Whether Resend refuses mail from an unverified domain. It would be a second line of defence only.

### Open questions for Kavinda

| # | Question | Recommendation | Until answered |
|---|---|---|---|
| P1 | Merge (c)? It lets domains become verified; with the switch off no mail or call follows | Yes, after (a), (b) and the security review. The test domain is needed before the switch, not before the merge | (c) stays an open PR |
| P2 | While email is off, a sequence that mixes calls and email stops completely, its calls too. Agreed? | Yes. Running half a sequence would call people who never got the email the call refers to | As recommended |

### Follow-ups to file (not in this item)
1. **Deleting a step finishes waiting recipients without contact.** The step is looked up by its exact number (`outreachOrchestratorWorker.ts:124-135`, `coldSequenceTickWorker.ts:66-78`), and a deleted one leaves a gap. By reading. Medium, before go-live.
2. **An outreach recipient who opted out is tried again every 5 minutes for ever** (`coldSendAdhoc.ts:158`, orchestrator `:232-240`). No email goes out, but it takes a place in each tick. By reading. Low.
3. **Other operator changes to pool domains and senders write no audit row** (create, caps, senders in `coldEmailAdmin.ts`), and the shared token names no person. CLAUDE.md rule 7.

## Log
- 2026-12-25 product-owner: spec written from a read of the code; no technical plan yet
- 2026-12-25 architect: technical plan; criterion 23 added for Q4
- 2026-12-25 architect: technical plan added; main session: plan accepted, (a) and (b) start
- 2026-12-25 main session: PRs (a) #42 and (b) #44 passed review. Part (c) built, backend and page; merged only after Kavinda approves it
- 2026-12-25 main session: PR (c) review passed with notes; all six findings fixed. Added to the criteria: a verified domain with a score under 50 starts in `COOLDOWN`; no successful read for 7 days means unverified; verify answers `gone` when Resend no longer has the domain
