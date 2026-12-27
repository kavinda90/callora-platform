# CAL-242: weak settings show at deploy time

- The three production bundles also refuse a weak `INTERNAL_SERVICE_TOKEN`, and `io` a weak `VAPI_WEBHOOK_SECRET` (rules of CAL-058). The compose files stop the deploy when either is missing. That is new for the second: `io` has never started without it, but the deploy reported success.
- A weak `DNC_HASH_PEPPER` is only reported in the log. Saved opt-outs match only with the pepper they were made with; refusing to start would push someone into changing it, and people who opted out could then be called.
- `docs/deployment/RUNBOOK.md` described an old deploy whose commands would do harm now. It points to `docs/ops/DEPLOY_PROD.md`. Server addresses and login names are out of the current docs; Git's history still has them.

- Approved in D-023 (4): `deploy.yml` waits until `edge`, `core` and `io` are healthy twice, 20 seconds apart, and fails unless its script ran to the end. The migration step no longer reads the rest of the script as its input, which could end a deploy early and green.

Tests: `tests/signing-secrets.test.ts`. No migration. Deploy: all bundles, after checking the two secrets on the server.

**Also here, CAL-137:** `tests/blocked-org-guard.test.ts` sees more ways to send, counts the places in each file, so that a second sender in a listed file needs a decision too, and removes comments with the TypeScript compiler. It found three files that weren't listed; all three already check.
