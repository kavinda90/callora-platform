# CAL-121 — Deletion and export cover everything

Second part of `CAL-070-gdpr-deletion.md` (the table of all kinds of data, and questions L1 to L8, are there).

## Part 1: the export (no decision needed)

- `services/crm-service/src/services/orgExport.ts` exports every kind of customer data: 46 more than before. No limit of 100,000 rows, and
  transcripts are whole. A file that isn't finished within five minutes is a failed download, never one that looks complete.
- Left out on purpose: access keys (the Zapier token was in the file until now), what Callora pays, vendors' error texts, and
  the kinds listed with a reason in `tests/export-coverage.test.ts`. That test fails when a new kind of data is forgotten.
- Emails that were sent are exported as they were, with their unsubscribe links. Those can only opt people out of this customer's emails.
- One export at a time per process, and large emails are read five at a time, because the process serves everyone.
- An operator's export has been recorded under the operator since CAL-276.
- Still open: the invoice list is read in crm-service, with the Stripe key, and holds the latest 100. A download of more than two minutes
  is cut off by the web server (CAL-122).

## Part 2: the erasing (approved, D-033)

Built in three PRs:

- **2a, our database** (`orgDeletion.ts`): the rows marked "erased" below. Addresses that opted out are first copied to the suppression list. Campaigns, contacts and leads stay as empty rows, because the calls and consents refer to them.
- **2b, vendors.** Stripe: every saved card is detached when the subscription is cancelled, before the erase; invoices stay. A customer whose deletion is called off after that step has to enter a card again. Vapi: an hourly job deletes each erased call and then clears `vapiCallId`, so a call that still has one is asked for again (`deletedCalls.ts`); one that fails waits a day. Local presence numbers were typed in by the customer, so only the rows go. Not done yet: copies of emails at Resend, if it offers a way: the message ids then have to be read before 2a erases them.
- **2c:** the periods, for deleted customers only (`retention.ts`, daily): consent 5 years after the deletion; payments, usage and the audit log 7 years, the email log 12 months, each from its own date. An admin of an overdue, suspended or cancelled account may download and delete (`authenticatePrivacy`). Invoices at Stripe stay there.

An unsubscribe link carries the address, so it works without the campaign. A complaint about an email whose row is gone blocks the address for everyone (`attributeResendEvent`).

Everything in the "Later" column, in the same transaction and the same repeated passes as today (`orgDeletion.ts`).

| Data | At deletion |
|---|---|
| Campaigns, deals, tasks, notes, deal history, bookings, opening hours, escalation routes, prices | erased |
| Marketing emails, lists, templates, automations, cold email, outreach, replies | erased, after the addresses that opted out are on the suppression list |
| Call analysis: signals, scorecards, coaching, prompt tests, transcript pieces, tool events | erased |
| Lead scores and enrichment, contact tags, GoHighLevel ids | erased |
| Webhook addresses, secrets and deliveries | erased |
| Unread cold replies (`ResendWebhookEvent`, `inbound.unread:<organisation>:`) | erased |
| Calls and transcripts at Vapi | deleted through Vapi's API, repeated daily until confirmed |
| Phone numbers | main numbers are given back already; rows of local presence numbers erased |
| Sending domains and mailboxes | done already by the daily job (`domainRelease.ts`) |
| Opt-outs, consent, invoices, logs, saved card, backups | by the periods below |

**Must keep working:** an unsubscribe link in an email that was sent before the deletion, and opt-outs that arrive after it.

### Decisions

Recommendations, not legal advice; the lawyer should confirm the periods.

| # | Question | Recommended |
|---|---|---|
| L1 | Opt-outs | keep without limit |
| L2 | Proof of consent, with the phone number | keep 5 years, then erase |
| L3, L4 | Contents of the CRM, emails and call analysis, here and at Vapi | erase at once; keep time, length and outcome of calls |
| L5 | Invoices, payments, credit history | keep 7 years; remove the saved card at once |
| L6 | Audit log, email log | 7 years; 12 months |
| L8 | Overdue, suspended and cancelled customers may delete and export too | yes |

L7 (copies in the customer's own GoHighLevel or calendar) is theirs; the privacy policy should say so (CAL-263). Backups hold deleted data
until they expire, 14 days by default.
