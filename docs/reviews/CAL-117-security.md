# CAL-117 security review: the second tracing setup is removed

**Verdict: PASS**

Branch `cal-117-trace-filter` (PR #144), commit 09bb337, reviewed 2026-12-27 against `origin/main`.
Removing it is the safer choice: the code would have sent addresses and vendor keys without a filter as soon as
somebody repaired it. No finding needs a change before the merge.

*Run* = tried in a throwaway copy. *Read* = by reading only.

## Findings

### 1. Info: two settings without effect stay in the example file
`.env.production.example:102-103`

`OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_TRACE_SAMPLE_RATE` do nothing any more. The plan says so and leaves the
file to the human. *Fix:* delete the two lines when the file is next edited. If the real settings have them, they are harmless.

## The questions

- **Does anything still need a removed package?** No. *Run:* a fresh `npm ci` from the branch's lock file, a build of
  everything, then without the development packages: all ten services, the platform worker and the three production
  bundles started, answered `/health` where they have it, and reported no missing module. *Read:* no
  Dockerfile, script, compose file or workflow names one of the packages, and nothing loads one with `--require`.
- **`@opentelemetry/api` stays** for `withSpan`, declared by `shared` and needed by Sentry. If it can't be loaded, `withSpan`
  runs the call without a span, so a phone call never depends on it.
- **Order at start-up:** unchanged in every `index.ts` and in `platform-service/src/worker.ts`, apart from the removed call:
  settings file, shared package, the check of required settings (calling and campaign), then the app. The check of the
  signing secrets, the crash handlers and Sentry's start are where they were; in the gateway Sentry still starts
  before Express is loaded. In notification-service only the import of the deleted file is gone. *Read*, and *Run* as above.
- **Sentry's filter:** `sentry.ts`, `sentryScrub.ts` and the gateway's copy aren't changed. *Run:* with a local stand-in
  for Sentry and every request traced, requests with a token, a key in the address and an email address in the path
  were reported without any of them.
- **Lock file:** compared package by package. 180 removed, none added, no version, source or checksum changed. The remaining
  differences are the services' own lists and npm's marks for development and optional packages (`yaml`,
  `@types/connect`, `lightningcss`); nothing in the code imports `yaml`. The lines that look new in the diff are
  packages that were there already.
- **Can traces still go anywhere else?** No. *Run:* with the old settings pointing to a local listener, all 14
  processes sent it nothing. The packages with OpenTelemetry in their name that are left belong to Sentry and Prisma,
  and none of them is an exporter. Sentry still gets its filtered traces if `SENTRY_DSN` is set.
- **The reason given is right:** the installed version has no `Resource` class any more, so the old code always
  stopped with an error (*Run*). No working feature is lost. `activeTraceId` had no users.
- No change to login, tenant isolation, webhooks, compliance checks or spend limits. No migration.

## Tests run

All workspaces and the root tests passed (`npm run test:all`), and everything builds. The frontend wasn't run: the change
doesn't touch it.

## Summary for Kavinda

Callora had a second, broken tool for recording what the servers do. It never worked, and repairing it would have sent
private data out. It is now gone, with 180 packages that nobody needs. Error reports to Sentry work as before, with
the same filter. Safe to merge. Two old lines in the example settings file can be deleted whenever you edit it.
