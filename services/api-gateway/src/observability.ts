/**
 * Self-contained OTel + /health helpers for api-gateway.
 *
 * The gateway doesn't depend on @callora/shared (it has its own Dockerfile
 * context), so this file mirrors shared/src/observability/* as a local copy.
 * Keep in sync.
 */

let otelStarted = false;

export function startOtel(serviceName = "api-gateway"): void {
  if (otelStarted || process.env.NODE_ENV === "test") return;
  otelStarted = true;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { NodeSDK } = require("@opentelemetry/sdk-node");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getNodeAutoInstrumentations } = require("@opentelemetry/auto-instrumentations-node");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { OTLPTraceExporter } = require("@opentelemetry/exporter-trace-otlp-http");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Resource } = require("@opentelemetry/resources");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { TraceIdRatioBasedSampler } = require("@opentelemetry/sdk-trace-base");

    const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "http://localhost:4318";
    const sampleRate = Number(process.env.OTEL_TRACE_SAMPLE_RATE || "0.1");

    const sdk = new NodeSDK({
      resource: new Resource({
        "service.name": serviceName,
        "deployment.environment": process.env.NODE_ENV || "development",
      }),
      sampler: new TraceIdRatioBasedSampler(sampleRate),
      traceExporter: new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, "")}/v1/traces` }),
      instrumentations: [
        getNodeAutoInstrumentations({ "@opentelemetry/instrumentation-fs": { enabled: false } }),
      ],
    });
    sdk.start();
    // eslint-disable-next-line no-console
    console.log(`[otel] started service=${serviceName} endpoint=${endpoint}`);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[otel] disabled:", (err as Error).message);
  }
}

// ---------------------------------------------------------------------
// Wave O1 — request-id + Sentry helpers (mirrored from shared).
// ---------------------------------------------------------------------

import type { RequestHandler, ErrorRequestHandler, Request } from "express";
import crypto from "crypto";
import { sampleAt, scrubEvent } from "./sentryScrub.js";

export const requestIdMiddleware: RequestHandler = (req, res, next) => {
  const incoming = req.headers["x-request-id"];
  const id = (typeof incoming === "string" && incoming) ? incoming : crypto.randomUUID();
  (req as Request & { requestId?: string }).requestId = id;
  res.setHeader("x-request-id", id);
  next();
};

let _sentry: any | null = null;
let _sentryInited = false;

export async function initSentry(serviceName: string): Promise<void> {
  if (_sentryInited) return;
  _sentryInited = true;
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    _sentry = require("@sentry/node");
    _sentry.init({
      dsn,
      release: process.env.SENTRY_RELEASE,
      environment: process.env.NODE_ENV ?? "development",
      serverName: serviceName,
      tracesSampler: sampleAt(Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0.05)),
      // No trace headers to anyone we call: they carry the path and Sentry's key.
      tracePropagationTargets: [],
      // Only a short list of fields leaves this process (CAL-114).
      beforeSend: scrubEvent,
      beforeSendTransaction: scrubEvent,
      // CAL-067: the default rejection listener prints the whole error,
      // message included. "none" still reports it and prints nothing.
      integrations: (defaults: { name: string }[]) =>
        defaults.map((i) =>
          i.name === "OnUnhandledRejection"
            ? _sentry.onUnhandledRejectionIntegration({ mode: "none" })
            : i
        ),
    });
    // eslint-disable-next-line no-console
    console.log(`[sentry] enabled for ${serviceName}`);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[sentry] init skipped (${(err as Error).message})`);
    _sentry = null;
  }
}

export const sentryErrorHandler: ErrorRequestHandler = (err, req, _res, next) => {
  if (_sentry) {
    try {
      // A client's own mistake (bad JSON, refused origin) is not worth an event.
      if ((err as { expose?: unknown } | null)?.expose === true) return next(err);
      _sentry.withScope((scope: any) => {
        const reqId = (req as Request & { requestId?: string }).requestId;
        if (reqId) scope.setTag("request_id", reqId);
        scope.setTag("path", req.path);
        _sentry.captureException(err);
      });
    } catch {
      /* swallow */
    }
  }
  next(err);
};

export interface HealthOpts {
  serviceName: string;
  pingDb?: () => Promise<unknown>;
  pingQueue?: () => Promise<unknown>;
}

export function makeHealthHandler(opts: HealthOpts) {
  return async (_req: unknown, res: any) => {
    let db: "ok" | "error" | "skipped" = "skipped";
    let queue: "ok" | "error" | "skipped" = "skipped";
    if (opts.pingDb) {
      try { await opts.pingDb(); db = "ok"; } catch { db = "error"; }
    }
    if (opts.pingQueue) {
      try { await opts.pingQueue(); queue = "ok"; } catch { queue = "error"; }
    }
    const status: "ok" | "degraded" = db === "error" || queue === "error" ? "degraded" : "ok";
    res.status(200).json({
      status,
      uptime: Math.round(process.uptime()),
      db,
      queue,
      version: process.env.GIT_SHA || process.env.npm_package_version || "unknown",
      service: opts.serviceName,
    });
  };
}

// ---------------------------------------------------------------------
// Wave O1 — public status aggregator. Calls each downstream service's
// /health endpoint with a short timeout and returns a consolidated
// status payload + per-service result. Cached for 5s in-memory so a
// busy /status page doesn't hammer the cluster.
// ---------------------------------------------------------------------

interface StatusEntry {
  service: string;
  url: string;
  status: "ok" | "degraded" | "down";
  latencyMs: number | null;
  error?: string;
  detail?: { db?: string; queue?: string; version?: string; uptime?: number };
}

interface StatusReport {
  status: "ok" | "degraded" | "down";
  generatedAt: string;
  services: StatusEntry[];
}

let _statusCache: { at: number; report: StatusReport } | null = null;

export async function buildStatusReport(targets: Array<{ service: string; url: string }>): Promise<StatusReport> {
  if (_statusCache && Date.now() - _statusCache.at < 5_000) return _statusCache.report;
  const results = await Promise.all(targets.map(async (t): Promise<StatusEntry> => {
    const t0 = Date.now();
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2_500);
      const r = await fetch(`${t.url.replace(/\/$/, "")}/health`, { signal: ctrl.signal });
      clearTimeout(timer);
      const latencyMs = Date.now() - t0;
      if (!r.ok) {
        return { service: t.service, url: t.url, status: "down", latencyMs, error: `http_${r.status}` };
      }
      const body = (await r.json()) as { status: string; db?: string; queue?: string; version?: string; uptime?: number };
      const status: "ok" | "degraded" | "down" =
        body.status === "ok" ? "ok" : body.status === "degraded" ? "degraded" : "down";
      return {
        service: t.service,
        url: t.url,
        status,
        latencyMs,
        detail: { db: body.db, queue: body.queue, version: body.version, uptime: body.uptime },
      };
    } catch (err) {
      return { service: t.service, url: t.url, status: "down", latencyMs: null, error: (err as Error).message };
    }
  }));
  const overall: "ok" | "degraded" | "down" =
    results.every((r) => r.status === "ok")
      ? "ok"
      : results.some((r) => r.status === "down")
        ? "degraded"
        : "degraded";
  const report: StatusReport = { status: overall, generatedAt: new Date().toISOString(), services: results };
  _statusCache = { at: Date.now(), report };
  return report;
}
