// Wave O1 — k6 baseline load test.
//
// Run with:
//   k6 run \
//     -e GATEWAY_URL=https://staging-gateway \
//     -e TENANT_JWT=<jwt> \
//     scripts/loadtest/baseline.js
//
// Stages:
//   30s ramp to 50 VUs   — warm up, validate caching
//   2m  hold at 50 VUs   — steady-state for percentile sampling
//   1m  spike to 200 VUs — burst-handling check
//   30s ramp down
//
// Thresholds fail the run if breached so CI can gate releases.

import http from "k6/http";
import { check, sleep } from "k6";
import { Trend } from "k6/metrics";

const GATEWAY_URL = __ENV.GATEWAY_URL || "http://localhost:4000";
const JWT = __ENV.TENANT_JWT || "";
const HEADERS = JWT
  ? { Authorization: `Bearer ${JWT}`, "Content-Type": "application/json" }
  : { "Content-Type": "application/json" };

const tStatus = new Trend("t_status_ms");
const tHealth = new Trend("t_health_ms");
const tDashboard = new Trend("t_dashboard_ms");

export const options = {
  scenarios: {
    baseline: {
      executor: "ramping-vus",
      startVUs: 0,
      stages: [
        { duration: "30s", target: 50 },
        { duration: "2m",  target: 50 },
        { duration: "1m",  target: 200 },
        { duration: "30s", target: 0 },
      ],
      gracefulRampDown: "30s",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<500", "p(99)<1500"],
    t_status_ms:    ["p(95)<300"],
    t_health_ms:    ["p(95)<150"],
    t_dashboard_ms: ["p(95)<800"],
  },
};

export default function () {
  // 1. /health — should always be < 100ms
  let r = http.get(`${GATEWAY_URL}/health`);
  tHealth.add(r.timings.duration);
  check(r, { "health 200": (x) => x.status === 200 });

  // 2. /api/status — aggregator, 5s cache so should be cheap
  r = http.get(`${GATEWAY_URL}/api/status`);
  tStatus.add(r.timings.duration);
  check(r, { "status 200/503": (x) => x.status === 200 || x.status === 503 });

  // 3. /api/stats — only if we have a tenant JWT (skips otherwise)
  if (JWT) {
    r = http.get(`${GATEWAY_URL}/api/stats`, { headers: HEADERS });
    tDashboard.add(r.timings.duration);
    check(r, { "stats 200": (x) => x.status === 200 });
  }

  sleep(1);
}
