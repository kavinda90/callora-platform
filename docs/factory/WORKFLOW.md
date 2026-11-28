# Callora software factory — workflow

How work moves through the agent team in `.claude/agents/`. The human (Kavinda) is the only person who
approves `needs-approval` items, merges to `main`, and deploys.

## Roles

| Agent | Model | Does | Writes |
|---|---|---|---|
| product-researcher | sonnet | Competitor, vendor, regulatory and codebase research | `docs/proposals/` |
| product-owner | sonnet | Triage, prioritise, spec, keep backlog ≤ 5 ready | `docs/backlog.md`, `docs/decisions.md`, specs in `docs/plans/` |
| architect | opus | Technical plan per item, audits | `docs/plans/`, `docs/reviews/architecture-*` |
| db-migration | opus | Schema + new migrations only | `shared/src/prisma/` |
| backend-dev | sonnet | One service per task | `services/<name>/` |
| frontend-dev | sonnet | Tenant + admin UI | `frontend/src/` |
| qa | sonnet | Tests only | `**/__tests__/`, `tests/` |
| security-reviewer | opus | Diff review + audits, verdict PASS / BLOCK | `docs/reviews/*-security.md` |
| devops | sonnet | CI, Docker, staging, runbooks (never deploys) | `.github/`, compose, `scripts/`, `docs/ops/` |

## Pipeline for one backlog item

```
proposal ─► product-owner (triage + spec) ─► human approves if needs-approval
        ─► architect (technical plan + task split)
        ─► db-migration (if schema) ─► backend-dev / frontend-dev (parallel where the plan allows)
        ─► qa ─► security-reviewer ─► human reviews + merges
```

1. **Branch:** one branch per item, `cal-###-<slug>`, from `main`. Parallel items use git worktrees
   (`git worktree add ../callora-cal-012 -b cal-012-…`).
2. **Handoffs are files.** Each agent reads the plan file and writes its result where the table says. Agents
   start with no memory of the chat, so the plan file must hold everything they need.
3. **Definition of done:** acceptance criteria met · `ci.yml` green · qa tests added · security verdict
   PASS or PASS WITH NOTES · backlog updated · human merged.

### Example session prompt

> Take CAL-002. Use product-owner to confirm the spec, architect to write the technical plan, then qa to
> implement it, then security-reviewer on the branch. Stop before merging and summarise for me.

## Seeing it: the factory board

```bash
npm run board        # → http://localhost:4321  (no install needed; Node 20+)
```

A local, read-only board built from the same files the agents write. Three views:
**Backlog** (Parking lot → Next → Ready → Now → Done), **Pipeline** (spec → plan → build → test →
review → merged, per item) and **Proposals & decisions**. Click a card for its plan, activity log,
branch commits, PR and security verdict.

- Source **GitHub** (default) reads `origin/main` plus each `cal-###-*` branch, so agent work shows up
  before it's merged. Press **Fetch** to pull the latest from GitHub. **Local files** reads your working tree.
- PR status appears if the `gh` CLI is installed and logged in; everything else works without it.
- How stages are detected: *spec* = `docs/plans/CAL-###-*.md` exists · *plan* = it has `## Technical plan` ·
  *build* = a `cal-###` branch exists · *test* = a `qa:` line in the plan's `## Log` ·
  *review* = `docs/reviews/CAL-###-security.md` exists · *merged* = branch merged, PR merged or item in *Done*.

So agents must keep the conventions: branch names `cal-###-<slug>`, one `## Log` line per role
(`- YYYY-MM-DD <role>: <what> (<commit>)`), and the backlog table columns unchanged.

## Research cycle (weekly, after launch; ad hoc before)

1. product-researcher writes ≤ 5 proposals.
2. product-owner triages them into the backlog and logs decisions.
3. Human gets a short digest: accepted, parked, rejected, and anything `needs-approval`.

## Phases

| Phase | Goal | Exit criteria |
|---|---|---|
| 1. Stabilise | Factory set up, CI running, deploy guarded | This branch merged; `ci.yml` green on `main` |
| 2. Safety net | Tests on isolation, auth, money, compliance, webhooks | CAL-002…006 done |
| 3. Audit | Architecture + security audit vs launch checklist | Gap list in backlog, critical items fixed |
| 4. Launch readiness | Staging, load test, onboarding checklist | Human signs off launch |
| 5. Build | Feature work from research | — |

Until phase 4 exits, new features go to the backlog's *Parking lot* (see product-owner rules).

## Cost guidance

- Use **opus** only where mistakes are expensive (architecture, schema, security). Everything else runs on sonnet.
- For bulk mechanical work (doc renames, boilerplate) a local model via Ollama is fine; keep it out of
  security, migrations and anything touching tenant data.
