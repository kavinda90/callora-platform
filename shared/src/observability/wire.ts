/**
 * Wave O1 — single-call observability wiring helper.
 *
 * Mounts request-id + Sentry request handler + http-metrics middleware
 * at the FRONT of an Express app. Returns a function the service must
 * call AFTER mounting all routes to attach the Sentry error handler.
 *
 * Usage in each createApp():
 *   const finishWiring = wireObservabilityFront(app, "auth-service");
 *   ... mount routes ...
 *   finishWiring(); // mounts sentry error handler last
 */

import type { Express } from "express";
import { requestIdMiddleware } from "./requestId.js";
import { httpMetricsMiddleware } from "./httpMetrics.js";
import { initSentry, sentryRequestHandler, sentryErrorHandler } from "./sentry.js";

export function wireObservabilityFront(app: Express, serviceName: string): () => void {
  // Fire-and-forget Sentry init — safe to await later but we don't need to.
  void initSentry({ serviceName });
  app.use(requestIdMiddleware);
  app.use(sentryRequestHandler);
  app.use(httpMetricsMiddleware);
  return () => {
    app.use(sentryErrorHandler);
  };
}
