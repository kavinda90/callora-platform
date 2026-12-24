# CAL-038 — Attribute outbound Resend events to the org that sent the message

needs-approval: yes (approved by Kavinda 2026-12-24) · type: compliance · owner: backend-dev · services: notification

## Spec

**Problem.** `services/notification-service/src/routes/resendWebhook.ts` decides which tenant an outbound event belongs to from
`EmailLog` alone (`:77-89`). It looks for `EmailLog.providerMessageId`, and when that finds nothing it takes the newest `EmailLog`
for the recipient address **in any org**. The fallback is the normal path:
- The only `EmailLog` write with a message id stores nodemailer's SMTP `Message-ID` (`lib/email.ts:161`, `:168-177`), not a Resend id.
- Cold sends record the Resend id on `ColdSend` (`workers/coldSendWorker.ts:343`, `workers/coldSendAdhoc.ts:303`).
- Campaign sends record it on `EmailSend` (`workers/emailCampaignWorker.ts:250`).

`ColdSend` and `EmailSend` are read only afterwards (`:124-141`). So an org that merely emailed the same person gets:
- the `BOUNCED` suppression, while the org that sent the message gets none (`:91-99`)
- its `EmailLog` row changed to BOUNCED, COMPLAINED or DELIVERED (`:100-102`, `:112-117`)
- `EMAIL_OPENED` / `EMAIL_CLICKED` events carrying the recipient address and the message id (`:180-189`), a cross-tenant leak

Source: CAL-027 security review finding 2 (F9, High).

**User story.** As a tenant, events about my emails affect only my data and reach only me, and another tenant's emails never
change my suppression list, logs or webhooks.

**Attribution rule.** The *matching rows* are all rows in `ColdSend`, `EmailSend` and `EmailLog` whose `providerMessageId` equals the
event's message id (`data.email_id`, `data.id` or `data.message_id`, as today at `:74-75`). The recipient address is never used to
find a row or an org. Each event falls into one of four cases:

| Case | When |
|---|---|
| Org | the matching rows hold exactly one distinct `organizationId`, and it is not null |
| Platform | matching rows exist and every `organizationId` is null (only `EmailLog` can be: platform and transactional mail) |
| Unmatched | no matching row, or the event has no message id |
| Conflicting | the matching rows hold more than one distinct `organizationId` (null counts as a value) |

| Case | Bounce suppression | Complaint suppression | `EmailLog` status | Tenant open / click event |
|---|---|---|---|---|
| Org | that org | global | matching rows updated | to that org, unless a `ColdSend` matched |
| Platform | global | global | matching rows updated | none |
| Unmatched | global | global | none | none |
| Conflicting | global | global | none | none |

"Bounce" means every event type that suppresses as a bounce today (`email.bounced` and `email.delivery_delayed`, `:91`). Which types
suppress is unchanged.

The conflicting case can't happen in normal operation, since each table's rows come from a different send. It fails toward the
widest suppression and the least disclosure, and is logged.

**Cold sends emit no tenant open or click events**, as today: the cold branch returns (`:136`) before the emit (`:180`). Adding
them would be a new feature.

**Acceptance criteria**

Each is checked by a test in `services/notification-service/src/__tests__/resendWebhook.test.ts` unless it says otherwise.

1. Org-b has a `ColdSend` with the event's message id and org-a has a newer `EmailLog` for the same address. `email.bounced` writes
   exactly one suppression, `(address, org-b, BOUNCED)`. Org-a's `EmailLog` is unchanged and nothing is written for org-a.
2. The same setup with an `EmailSend` owned by org-b in place of the `ColdSend` gives the same result.
3. With an `EmailSend` owned by org-b, `email.opened` and `email.clicked` each call `emitTenantEvent` once, for org-b, with the
   `EmailSend` address and the message id. This holds whether or not any `EmailLog` exists for the address.
4. With a `ColdSend` match, `email.opened` and `email.clicked` call `emitTenantEvent` for no org.
5. With only an `EmailLog` matched by message id and owned by org-1, behaviour is as today: org-1 suppression on bounce, status
   update on that row, open and click events to org-1.
6. The address that is suppressed, and sent in a tenant event, comes from the matched row (`ColdSend.email`, then `EmailSend.email`,
   then `EmailLog.recipient`), lower-cased, even when `data.to` differs. When unmatched or conflicting it is `data.to[0]`. With no
   address at all, no suppression is written and the response is 200.
7. Unmatched `email.bounced`, both with an unknown message id and with no message id, while org-a has an `EmailLog` for the address:
   one global suppression (`organizationId: null`, BOUNCED), no `EmailLog` change, no tenant event, 200, event marked processed.
8. Unmatched `email.delivered`, `email.opened` and `email.clicked` in the same setup write nothing except the
   `ResendWebhookEvent` row and emit nothing.
9. `email.complained` writes a global suppression in all four cases and never an org-scoped one. In the Org case the matching
   `EmailLog` rows are set to COMPLAINED.
10. Platform case (`EmailLog` with `organizationId: null` matched by message id): bounce writes a global suppression, the row's
    status is updated, no tenant event is emitted.
11. Conflicting case (`ColdSend` in org-b and `EmailLog` in org-a with the same message id): bounce writes a global suppression,
    no `EmailLog` changes, no tenant event, and one error is logged that contains no email address and no secret.
12. No org id from the payload is ever used: a payload naming another org in `data` or at the top level changes none of the above.
13. No suppression call ever receives `organizationId: undefined`. A global row is written only through `organizationId: null`.
14. A failure in any ownership lookup returns 500, writes no suppression or `EmailLog` change, and leaves the event unprocessed.
    Redelivery with the same `svix-id` then gives the normal result.
15. The `ColdSend` and `EmailSend` outcome handling is unchanged: CAL-039's transaction and the legacy campaign stamps and counters
    still apply to the matched row in every case. All CAL-039 tests still pass.
16. The two F9 `it.fails` tests (`resendWebhook.test.ts:423`, `:429`) become passing `it`, with their assertions unchanged.
    Fixtures may gain the columns real rows always have (`ColdSend.organizationId`, `ColdSend.email`).
17. The test at `:337-341` expects the old address fallback. It is changed to expect the Unmatched result (criterion 7).
18. No schema change and no new dependency. `npx tsc -p services/notification-service --noEmit` and
    `npm test -w @callora/notification-service` pass.

**Behaviour changes to expect**
- **A matched cold-send bounce is now scoped to the sender.** Today it is usually global, because no `EmailLog` exists for the
  address. After this item other tenants are not blocked by it. This is the intended F9 fix (see the open question).
- Events for SMTP mail sent through `sendTenantEmail` are Unmatched, because the stored SMTP id is not the Resend id. Their
  `EmailLog` status is no longer updated by guesswork, and their bounces suppress globally.
- Campaign opens and clicks will reach the sending org reliably. Delivery to the tenant's endpoint still depends on CAL-037.
- A webhook can arrive before the send worker has saved the message id. It is then Unmatched: a bounce still suppresses
  (globally), but that send's stats are not recorded. This is no worse than today.

**Out of scope**
- Which event types suppress (CAL-033 / D-005).
- Status ordering (CAL-044) and domain cooldown (CAL-042).
- Tenant open or click events for cold sends.
- Making the legacy `EmailSend` branch retry-safe.
- Production routing of the webhook (CAL-030) and BullMQ job ids (CAL-037).
- Null-org suppression fixes in other files (CAL-034, CAL-035).
- Repairing rows already written for the wrong org. The product is not live.

**Compliance / security notes**
- Tenant isolation (CLAUDE.md rule 1): the org comes only from our own rows, found by the message id in a Svix-signed event.
- Suppression (rule 5): every bounce or complaint with an address still writes a suppression. It is narrowed only when we know
  which single org sent the message. Complaints stay global.
- Rule 6: signature check, `svix-id` idempotency and raw-body mounting are unchanged.
- Global suppression rows are listed to every tenant, and BOUNCED addresses are not masked
  (`services/calling-service/src/routes/compliance.ts:193-209`). This already happens today. This item adds no new way to create a
  global row for a message we can attribute to one org.
- `EmailLog.providerMessageId` is neither unique nor indexed (`schema.prisma:269-283`), so the lookup must consider every row that
  matches, not only the first.
- Blocks CAL-030, and must land before CAL-037.

**Open question for Kavinda**
- Should a permanent bounce on an attributed send also add a global suppression? A dead mailbox is dead for every tenant, and a
  second tenant mailing it costs deliverability. Against that, one tenant's event would block the address for all, and the address
  would show unmasked in every tenant's suppression list. **Default in this spec: no, sender's org only**, which matches the route's
  existing policy for attributed bounces and the pinned F9 test. A bounce is not an opt-out, so no consent rule depends on the
  answer. A "yes" can be added later without a schema change, and it would revise criteria 1, 2 and 16.

## Log
- 2026-12-24 product-owner: spec
