# CAL-119 — a marketing campaign can be sent from another customer's domain

## Problem
All customers' domains are registered in one Resend account, and a campaign's `fromEmail` was never checked. A could send as `billing@b.test`, passing B's SPF and DKIM. `fromName` was pasted into the From header, so a name holding an address could do something similar, in cold email too. Nothing is sent today, because the queue rejects the job names (CAL-037).

## Change (notification-service only, no migration)
- `lib/senderAddress.ts`: `ownsSenderAddress` (exact domain, own organisation, optionally verified) and `formatFrom` (the name can't hold an address or a line break).
- Saving a campaign needs a domain the organisation registered. Send and schedule need it verified (`WARMING` or `ACTIVE`).
- The worker checks again before dispatching and before every batch, and marks the campaign `FAILED` without charging or sending.
- Cold and outreach sends already choose the sender from the organisation's own or our shared domains; they now use `formatFrom`.

## Behaviour to know about
A customer without a registered domain can no longer save a marketing campaign. The message says where to add one.

## Log
- 2026-12-25 main session: built and tested; tests fail without the checks
