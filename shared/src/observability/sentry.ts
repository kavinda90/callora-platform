/**
 * Wave O1 — Sentry SDK wrapper.
 *
 * Optional dependency: services can import { initSentry, captureError,
 * sentryRequestHandler, sentryErrorHandler } unconditionally; the
 * functions no-op when SENTRY_DSN is unset.
 *
 * The SDK is loaded via dynamic import so services without @sentry/node
 * installed (in dev) still build.
 */

import type { RequestHandler, ErrorRequestHandler } from "express";
import { sampleAt, scrubEvent } from "./sentryScrub.js";

interface InitOpts {
  serviceName: string;
  release?: string;
  tracesSampleRate?: number;
}

let _sentry: any | null = null;
let _initialized = false;

export async function initSentry(opts: InitOpts): Promise<void> {
  if (_initialized) return;
  _initialized = true;
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;
  try {
    // Dynamic import so services that don't depend on @sentry/node still
    // type-check.
    _sentry = (await import("@sentry/node")).default ?? (await import("@sentry/node"));
    _sentry.init({
      dsn,
      release: opts.release ?? process.env.SENTRY_RELEASE,
      environment: process.env.NODE_ENV ?? "development",
      serverName: opts.serviceName,
      tracesSampler: sampleAt(opts.tracesSampleRate ?? Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0.05)),
      // No trace headers to anyone we call: they carry the path and Sentry's key.
      tracePropagationTargets: [],
      // Only a short list of fields leaves this process (CAL-114).
      beforeSend: scrubEvent,
      beforeSendTransaction: scrubEvent,
      // Don't auto-capture pino/prisma noise; we'll send explicit
      // captures from error handlers.
      // CAL-067: Sentry's default rejection listener prints the whole error,
      // message included. "none" still reports it to Sentry and prints nothing.
      integrations: (defaults: { name: string }[]) =>
        defaults.map((i) =>
          i.name === "OnUnhandledRejection"
            ? _sentry.onUnhandledRejectionIntegration({ mode: "none" })
            : i
        ),
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[sentry] init failed for ${opts.serviceName}: ${(err as Error).message}`);
    _sentry = null;
  }
}

export function captureError(err: unknown, context?: Record<string, unknown>): void {
  if (!_sentry) return;
  try {
    if (context) _sentry.setContext("extra", context);
    _sentry.captureException(err);
  } catch {
    /* never throw from telemetry */
  }
}

/** Sends what is still queued, before the process exits. */
export async function closeSentry(timeoutMs: number): Promise<void> {
  if (!_sentry) return;
  try {
    await _sentry.close(timeoutMs);
  } catch {
    /* never throw from telemetry */
  }
}

/**
 * Express request handler that attaches Sentry scope per request.
 * Mount BEFORE routes. No-op when Sentry isn't initialized.
 */
export const sentryRequestHandler: RequestHandler = (req, _res, next) => {
  if (!_sentry) return next();
  try {
    _sentry.withScope((scope: any) => {
      const reqId = (req as { requestId?: string }).requestId;
      if (reqId) scope.setTag("request_id", reqId);
      // One process runs several services.
      const service: unknown = req.app?.locals?.service;
      if (typeof service === "string") scope.setTag("service", service);
      scope.setTag("path", req.path);
      next();
    });
  } catch {
    next();
  }
};

/**
 * Express error handler — captures exceptions to Sentry then forwards.
 * Mount LAST in the middleware chain.
 */
export const sentryErrorHandler: ErrorRequestHandler = (err, req, _res, next) => {
  if (_sentry) {
    try {
      // A client's own mistake (bad JSON, refused origin) is not worth an event.
      if ((err as { expose?: unknown } | null)?.expose === true) return next(err);
      _sentry.withScope((scope: any) => {
        const reqId = (req as { requestId?: string }).requestId;
        if (reqId) scope.setTag("request_id", reqId);
        // One process runs several services.
        const service: unknown = req.app?.locals?.service;
        if (typeof service === "string") scope.setTag("service", service);
        scope.setTag("path", req.path);
        _sentry.captureException(err);
      });
    } catch {
      /* never throw */
    }
  }
  next(err);
};
