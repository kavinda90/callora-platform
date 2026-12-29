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
 *   finishWiring(); // mounts sentry error handler + final error handler last
 *
 * CAL-067 — also binds the crash guard to the logger, the error counter and
 * Sentry. Bundles and workers use guardApp / reportError / watchWorker.
 *
 * CAL-081 — guardApp and watchWorker also register the server and the worker for
 * the shared shutdown.
 */

import type { Express, Request, Response } from "express";
import { requestIdMiddleware } from "./requestId.js";
import { httpMetricsMiddleware } from "./httpMetrics.js";
import { initSentry, sentryRequestHandler, sentryErrorHandler } from "./sentry.js";
import { logger } from "./logger.js";
import { errorsCounter } from "./metrics.js";
import {
  guardApp as guardExpressApp,
  installProcessHandlers as installHandlers,
  describeError,
  closeWithUpstream,
  plainProxyError,
  type ErrorKind,
  type ErrorReport,
} from "./crashGuard.js";
import { trackServer, trackWorker } from "../shutdown.js";

export { closeWithUpstream, plainProxyError };

/** One counter increment and one log line, safe fields only. Never throws. */
function report(r: ErrorReport): void {
  try {
    errorsCounter.inc({
      service: r.app,
      kind: r.kind,
      route: r.route ?? "none",
      status: r.status === undefined ? "none" : String(r.status),
    });
  } catch {
    /* never throw from telemetry */
  }
  try {
    logger.error(r, "[callora] error");
  } catch {
    /* never throw from telemetry */
  }
}

/** Call before the routes; call the result after the last one. */
export function guardApp(app: Express, name: string): () => void {
  names.set(app, name);
  app.locals.service = name;
  const finish = guardExpressApp(app, name, report, sentryErrorHandler);
  const target = app as unknown as { listen: (...args: unknown[]) => Parameters<typeof trackServer>[0] };
  const listen = target.listen;
  target.listen = function trackedListen(this: unknown, ...args: unknown[]) {
    const server = listen.apply(this, args);
    trackServer(server);
    return server;
  };
  return finish;
}

export function installProcessHandlers(name: string): void {
  installHandlers(name, report);
}

/** Report a failure that has no request behind it. */
export function reportError(kind: ErrorKind, name: string, err: unknown, route?: string): void {
  report({ kind, app: name, route, ...describeError(err) });
}

/** The name an app was given to guardApp. */
const names = new WeakMap<object, string>();
function appName(app: unknown): string {
  return (app ? names.get(app as object) : undefined) ?? "route";
}

/**
 * Answers a request that failed: 500 with a fixed text, as the final handler of
 * guardApp does. The error is logged and counted without its own text, which can
 * quote the query, a customer's data or a vendor (CAL-221).
 */
export function serverError(res: Response, err: unknown): void {
  const req = res.req as (Request & { requestId?: unknown }) | undefined;
  const started = res.headersSent;
  const path: unknown = req?.route?.path;
  const id = req?.requestId;
  report({
    kind: "request",
    app: appName(req?.app),
    requestId: typeof id === "string" && /^[\w-]{1,128}$/.test(id) ? id : undefined,
    method: req?.method,
    route: typeof path === "string" ? `${req?.baseUrl.toLowerCase()}${path}` : req?.baseUrl ? `${req.baseUrl.toLowerCase()}/*` : "unmatched",
    status: started ? res.statusCode : 500,
    ...describeError(err),
  });
  // Part of an answer is out: close, so it can't be taken for a whole one.
  if (started) res.destroy();
  else res.status(500).json({ error: "Internal server error" });
}

/** The part of a BullMQ Worker that watchWorker needs. */
export interface WorkerLike {
  name: string;
  on(event: "failed", listener: (job: { name: string } | undefined, err: Error) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  close(): Promise<unknown>;
}

/**
 * Log and count a worker's failures. It only listens: BullMQ still marks the
 * job failed and retries it as configured. The worker is closed on shutdown.
 */
export function watchWorker(worker: WorkerLike, name: string): void {
  trackWorker(worker);
  worker.on("failed", (job, err) => {
    const jobName = job?.name;
    const label = jobName && /^[\w.:$-]{1,64}$/.test(jobName) ? jobName : "unknown";
    reportError("job", name, err, `${worker.name}/${label}`);
  });
  worker.on("error", (err) => {
    reportError("worker", name, err);
  });
}

export function wireObservabilityFront(app: Express, serviceName: string): () => void {
  // Fire-and-forget Sentry init — safe to await later but we don't need to.
  void initSentry({ serviceName });
  app.use(requestIdMiddleware);
  const finishGuard = guardApp(app, serviceName);
  app.use(sentryRequestHandler);
  app.use(httpMetricsMiddleware);
  return finishGuard;
}
