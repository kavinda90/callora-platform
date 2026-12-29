# CAL-276: who made a change, in the customer's audit log

**Problem.** The findings of `docs/reviews/CAL-274-*.md` that were left: only three places say when an operator acted as the customer, and nobody can tell two operators apart.

**Plan.**
- One helper in `shared/src/customerAudit.ts` replaces the copies in auth-, crm-, calling-, notification-, campaign- and lead-service. It is in the shared package because every service needs the same answer. It imports nothing.
- `metadata.byOperator` is for the customer. The operator's id goes into `target`, which the customer's route doesn't select and the export doesn't contain. No migration.
- A role change by an operator loses the member's id in `target`; it is still in `entityId`.
- The page shows both, and whether sandbox mode went on or off.
- Removing a blacklist entry that another request just removed answers 404.
- The fake database takes back a list of writes when one fails, so the tests notice if a change and its row are separated.

**Not included.** Rows of billing-service: customers don't see them, and operators can't change a plan.
