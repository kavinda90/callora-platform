# CAL-106 — Nothing stays behind after a deletion

Work that was running when a customer's data was erased can still write rows. They were erased at once and 15 minutes
later, but a restart lost the second pass.

- crm-service erases again every day at 04:45 UTC, for every deletion completed in the last 30 days. The schedule is
  kept in Redis. The pass only writes rows that still hold something, takes one organisation at a time, and one that
  fails doesn't stop the others; the job then fails and is tried twice more.
- The end-of-call report checks again after it has saved the words. Deleted meanwhile: they are removed again and no
  follow-up starts. A deletion that is marked after that second check erases later than the save, so it sees the row.
- A lead search checks before each lead it stores.

Not here: what the first part of CAL-070 leaves in place (for example the enrichment of a lead) belongs to its second part.
No migration, no new setting, no new dependency.

## Log

- 2026-12-26 built by the main session.
