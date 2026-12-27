# CAL-148: every operator change to sender domains and mailboxes is audited

The first half of the item, a person who opted out being tried again every 5 minutes, was already fixed: they become `UNSUBSCRIBED`.

## Acceptance criteria
1. Adding a pool domain, changing a domain's settings, and adding, changing or deleting a mailbox as an operator each leave one `AuditLog` row. A status change keeps the row it had.
2. A row says what changed: numbers and dates with old and new value. Notes, names, addresses and signatures are only named.
3. A change that changes nothing, or is refused, leaves no settings row.
4. Mailbox changes and their rows are saved together. A domain change is saved even if its row fails; that is logged.

The shared token still names no person: `actorId` stays `cold-email-admin`. A login for this page is a separate change.
