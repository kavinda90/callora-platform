# CAL-117: the second tracing setup is removed

`startOtel()` was meant to send traces of every request, database query and vendor call to a collector. It never started with the installed version, and the production bundles don't call it. Repairing it would have sent addresses, message texts and keys along, without a filter.

**Removed instead of repaired:** `startOtel()` in shared, api-gateway and notification-service, its calls, and its five packages in each service (180 packages in the lock file; none added, no version changed).

**Stays:** Sentry's tracing with its short list of allowed fields (CAL-114), and `withSpan`, which feeds it.

If traces to a collector are wanted later, start with the filter. The two `OTEL_` lines in `.env.production.example` no longer do anything; that file is for the human to edit.
