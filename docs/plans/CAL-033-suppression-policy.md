# CAL-033 — Suppress only permanent bounces and complaints, and never weaken a suppression

needs-approval: yes (policy is D-005; Kavinda asked for this item to be started 2026-12-25) · type: compliance · owner: backend-dev · services: notification

## Spec

**Problem.** The Resend webhook does not follow D-005, and its suppression writes can lose information.
- `services/notification-service/src/routes/resendWebhook.ts:99-108`: every `email.bounced`, whatever its type, and every
  `email.delivery_delayed` adds a BOUNCED suppression and sets `EmailLog` to BOUNCED. A routine deferral loses a good address for good,
  because tenants can only remove MANUAL rows (`services/calling-service/src/routes/compliance.ts:224-230`).
- Every `email.bounced` also stops the cold recipient, counts a bounce and costs the sender domain 2 points
  (`lib/coldSendEvents.ts:83-91`), and stamps a legacy campaign send as bounced (`resendWebhook.ts:154-156`).
- `lib/suppression.ts:22,32` overwrites the stored reason, so a later bounce turns COMPLAINED or UNSUBSCRIBED into BOUNCED.
- An org-scoped write for a deleted organisation fails on the `organizationId` foreign key (P2003, `schema.prisma:606`), and every Svix
  retry fails the same way. Nobody is suppressed (CAL-038 review, finding 1).

**User story.** As a tenant, a temporary delivery problem does not cost me a contact. As a recipient, once I complain or opt out, that
record holds and stops further mail.

**Bounce classes** (from `data.bounce.type` on `email.bounced`)

| Class | Value | Effect |
|---|---|---|
| Permanent | `Permanent`, compared ignoring case | as a bounce today |
| Temporary | `Transient`, `Temporary`, `Undetermined`, ignoring case | nothing |
| Unrecognised | missing, not a string, or any other value | nothing, plus one warning |

Casing carries no meaning, so `permanent` is a hard bounce. A missing or unknown value is not treated as permanent: D-005 names one value
that suppresses, a bounce is not an opt-out (D-007), and a wrong suppression can't be undone by the tenant. The cost of being wrong the
other way is more mail to a dead address. The warning is there so that a change in Resend's payload shape does not silently switch bounce
suppression off.

**Effects by event**

| | Permanent bounce | Temporary or unrecognised bounce, and `delivery_delayed` |
|---|---|---|
| Suppression | BOUNCED, scope per D-007 | none |
| `EmailLog` status | BOUNCED | unchanged |
| `ColdSend` row, sequence bounce counter | as today | unchanged |
| Cold recipient | stopped | not stopped |
| Domain reputation | 2 points | no penalty |
| Legacy `EmailSend` and campaign counter | as today | unchanged |

"Scope per D-007" means the sending org when CAL-038 attributes the
event to one org, and global in the platform, unmatched and conflicting cases. Complaints stay global.

**Reason precedence**, for each row (org rows and global rows alike):
`COMPLAINED` > `UNSUBSCRIBED` > `BOUNCED` > `MANUAL`.
A write replaces `reason` and `source` when the new reason is equal or higher, and otherwise changes nothing. A stored reason outside this
list is never overwritten. `MANUAL` is lowest because the tenant can delete it, so an automatic event must be able to lock the row.
`reason` is a free string in the schema (`schema.prisma:602`), not an enum.

**Acceptance criteria**

Checked by tests in `services/notification-service/src/__tests__/` unless said otherwise.

1. `email.bounced` with type `Permanent`, `permanent` or `PERMANENT` writes the suppression, sets `EmailLog` to BOUNCED and applies the
   cold-send and legacy campaign outcomes as today.
2. `email.bounced` with type `Transient`, `Temporary` or `Undetermined` (any casing), and `email.delivery_delayed`, write no suppression, no
   `EmailLog`, `ColdSend`, `ColdRecipient`, `ColdSequence`, `ColdEmailDomain`, `EmailSend` or `EmailCampaign` change, and emit no tenant
   event. The response is 200 and the event is marked processed.
3. `email.bounced` with no `data.bounce`, no `type`, a non-string type or an unknown string behaves as criterion 2 and logs exactly one
   warning. The warning holds the event id and says whether the type was missing or unrecognised. It holds no email address, no payload and
   no raw value unless that value is 1 to 32 letters. Criteria 1 and 2 log no such warning.
4. A temporary bounce followed by a permanent bounce for the same message (different `svix-id`), for a `ColdSend` and for an `EmailSend`:
   the second stamps the row, counts once, stops the cold recipient and applies one domain penalty. The reverse order gives the same totals.
5. `email.unsubscribed` and `contact.unsubscribed` behave exactly as today (no suppression write; see Out of scope).
6. A stored UNSUBSCRIBED row, as `routes/emailCompliance.ts` writes it, survives a later permanent bounce for the same org unchanged.
7. Precedence, for an org row and for a global row, over every pair of the four reasons: the stored `reason` and `source` are the higher
   one, or the newer one when equal. A stored reason outside the list is unchanged.
8. The precedence condition is part of the update itself, so a complaint committed between a bounce's read and its write is not overwritten.
9. An org-scoped suppression write that fails with P2003 writes a global row with the same reason and source, under the same precedence,
   logs one warning without the address, and the event completes with 200. A redelivery adds no second row.
10. Any other error on a suppression write, and a P2003 from any other write, still returns 500, writes no global row in its place and
    leaves the event unprocessed.
11. No suppression write receives `organizationId: undefined`.
12. CAL-038 attribution and CAL-039 transaction behaviour are otherwise unchanged. Existing tests that expect the old policy are updated:
    bounce fixtures carry `data.bounce.type: "Permanent"`, and `resendWebhook.test.ts:311` expects no suppression for a delay.
13. No schema change and no new dependency. `npx tsc -p services/notification-service --noEmit` and
    `npm test -w @callora/notification-service` pass.

**Behaviour changes to expect**
- A temporarily bounced message stays at its earlier status (usually SENT) and is not in bounce counts. The cold sequence goes on to its
  next step, and an address that only ever soft-bounces is never suppressed.
- A dead organisation's late bounce blocks the address for everyone. This needs a hard-deleted org, which no code does today.

**Out of scope**
- Writing a suppression for `email.unsubscribed` / `contact.unsubscribed`. Resend's published event list has neither (checked 2026-12-25,
  https://resend.com/docs/webhooks/event-types), so it would be code for events that never arrive. Our one-click link is the opt-out path.
- `email.suppressed`, which Resend sends when its own suppression list blocks a send. We ignore it today. Proposed follow-up.
- Domain COOLDOWN overwriting other statuses (CAL-042).
- Event ordering and status precedence on send rows (CAL-044), beyond criterion 4.
- `routes/emailCompliance.ts`, including its null-org upsert (CAL-034). It and `workers/coldReplyWorker.ts:82-98` write UNSUBSCRIBED
  directly, not through `upsertSuppression`. Both write org rows, which no code marks COMPLAINED today, so they can't downgrade one now.
  CAL-034 gets the precedence by switching to the helper.
- Production routing of the webhook (CAL-030), raw error logging at `resendWebhook.ts:197` (CAL-048), masking global rows (CAL-055).
- Other Resend event types, and any change to org attribution.
- Repairing rows already written. The product is not live.

**Compliance / security notes**
- CLAUDE.md rule 5: complaints and opt-outs keep their record and keep blocking. Nothing here removes a suppression row.
- Resend documents three bounce types, `Permanent`, `Transient` and `Undetermined`
  (https://resend.com/docs/dashboard/emails/email-bounces), and its payload example also names `Temporary`. This matches D-005. CAL-030 go-live should confirm them against a real payload by sending to a
  known-bad address and checking that a suppression appears and the criterion 3 warning does not.
- Rule 6 (signature, idempotency, raw body) is unchanged.

**Open question for Kavinda**
- D-005 does not cover a bounce whose type is missing or unrecognised. **Default in this spec: do not suppress, log a warning.** If you
  prefer to suppress, only criterion 3 and the class table change.

## Log
- 2026-12-25 product-owner: spec
- 2026-12-25 main session: checked Resend docs; removed the unsubscribe-event suppression (events do not exist), confirmed bounce types
