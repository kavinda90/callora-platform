# Plans

One file per backlog item: `CAL-###-<slug>.md`.

1. **Spec** (product-owner): problem, user story, numbered acceptance criteria, out of scope, affected
   services, compliance/security notes, `needs-approval: yes|no`.
2. **Technical plan** (architect, appended): approach, changes by owner, schema, cross-cutting checks,
   tests required, risks & rollback, order.
3. **Log** (each agent appends one line when done): `- YYYY-MM-DD <role>: <what was done> (<commit>)`.

Reviews go in `docs/reviews/`.

Branch names must contain the item id (`cal-###-<slug>`) and each role adds a `## Log` line — the
factory board (`npm run board`) uses both to show where an item is in the pipeline.
