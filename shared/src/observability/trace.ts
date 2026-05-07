/**
 * Wave O1 — `withSpan` helper for explicit instrumentation of hot paths.
 *
 * Wrapping a function in `withSpan("vapi.createCall", attrs, () => ...)`
 * creates a child span on the active OTel context (started by NodeSDK
 * auto-instrumentation when an HTTP request comes in). No-op when OTel
 * isn't started.
 */

import { logger } from "./logger.js";

let _api: typeof import("@opentelemetry/api") | null = null;
function getApi(): typeof import("@opentelemetry/api") | null {
  if (_api) return _api;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    _api = require("@opentelemetry/api");
    return _api;
  } catch {
    return null;
  }
}

export async function withSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: () => Promise<T>,
): Promise<T> {
  const api = getApi();
  if (!api) return fn();
  const tracer = api.trace.getTracer("@callora/shared");
  return tracer.startActiveSpan(name, async (span) => {
    try {
      for (const [k, v] of Object.entries(attributes)) {
        span.setAttribute(k, v as never);
      }
      const out = await fn();
      span.setStatus({ code: api.SpanStatusCode.OK });
      return out;
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: api.SpanStatusCode.ERROR, message: (err as Error).message });
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * Prisma slow-query logger — drop-in middleware for `prisma.$use`.
 * Threshold defaults to 250ms (override via PRISMA_SLOW_QUERY_MS).
 */
export function makePrismaSlowQueryMiddleware() {
  const threshold = Number(process.env.PRISMA_SLOW_QUERY_MS || 250);
  return async (params: { model?: string; action: string }, next: (params: unknown) => Promise<unknown>) => {
    const t0 = Date.now();
    try {
      return await next(params);
    } finally {
      const dt = Date.now() - t0;
      if (dt >= threshold) {
        logger.warn(
          { model: params.model, action: params.action, durationMs: dt },
          "[prisma] slow query",
        );
      }
    }
  };
}
