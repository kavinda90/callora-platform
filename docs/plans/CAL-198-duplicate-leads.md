# CAL-198 — One lead for one phone number

Numbers were compared as text, so `+15125550100` and `+1 512-555-0100` became two leads.

- `phoneKey()` in `@callora/shared` (main session signs off the shared change): the number as `parsePhone` reads it, or
  the text itself if it can't be read.
- **Lead search:** compared with every lead of the organisation, as before. The last two digits narrow the query.
- **Import:** compared with the leads of that campaign, as before, and within the file. The campaign's numbers are read
  once, not once per row. The same number may still be in two campaigns.

Not covered: duplicates that exist already, and two imports or searches at the same moment.

## Log

- 2026-12-26: built.
- After the review: a demo call's lead doesn't count as a duplicate; the import saves its rows in one query.
