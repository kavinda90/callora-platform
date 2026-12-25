/**
 * Express middleware that records per-request count + latency to Prometheus.
 *
 * The route label is the mount path plus the route pattern, e.g.
 * "/api/campaigns/:id". It is never the raw path: every label value is kept in
 * memory for the life of the process, so a caller could exhaust it (CAL-086).
 * The mount path is lower-cased because Express ignores case.
 */

import {
  httpRequestCounter,
  httpRequestDurationHistogram,
} from "./metrics";

// A bundle and each app mounted in it install this middleware; the first one counts.
const COUNTED = Symbol.for("callora.httpMetrics.counted");

// Set by the crash guard where an error happened. By `finish`, Express has already
// dropped the mount path of the router the error left.
const FAILED_ROUTE = Symbol.for("callora.crashGuard.route");

interface ReqLike {
  method: string;
  route?: { path?: unknown };
  baseUrl?: string;
  [COUNTED]?: boolean;
  [FAILED_ROUTE]?: string;
}
interface ResLike {
  statusCode: number;
  on: (event: string, cb: () => void) => void;
}
type Next = () => void;

const SERVICE = process.env.SERVICE_NAME || "callora";

function routeLabel(req: ReqLike): string {
  if (req[FAILED_ROUTE] !== undefined) return req[FAILED_ROUTE];
  const mount = (req.baseUrl ?? "").toLowerCase();
  const pattern = req.route?.path;
  if (pattern !== undefined) return mount + String(pattern);
  return mount ? `${mount}/*` : "unmatched";
}

export function httpMetricsMiddleware(
  req: ReqLike,
  res: ResLike,
  next: Next
): void {
  if (req[COUNTED]) return next();
  req[COUNTED] = true;
  const start = process.hrtime.bigint();
  res.on("finish", () => {
    const durSec =
      Number(process.hrtime.bigint() - start) / 1_000_000_000;
    const labels = {
      service: SERVICE,
      method: req.method,
      route: routeLabel(req),
      status: String(res.statusCode),
    };
    httpRequestCounter.inc(labels);
    httpRequestDurationHistogram.observe(labels, durSec);
  });
  next();
}
