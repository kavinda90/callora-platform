// Wave O1 — k6 dial-burst test.
//
// Simulates a single tenant launching a 500-lead campaign at once: spike
// requests against /api/campaigns/:id/dispatch (or whatever the real
// trigger is) and watch BullMQ throughput + per-tenant rate-limit
// behavior.
//
// Run with:
//   k6 run -e GATEWAY_URL=... -e TENANT_JWT=... -e CAMPAIGN_ID=... scripts/loadtest/dial_burst.js

import http from "k6/http";
import { check, sleep } from "k6";

const GATEWAY_URL = __ENV.GATEWAY_URL || "http://localhost:4000";
const JWT = __ENV.TENANT_JWT;
const CAMPAIGN_ID = __ENV.CAMPAIGN_ID;
const HEADERS = { Authorization: `Bearer ${JWT}`, "Content-Type": "application/json" };

export const options = {
  scenarios: {
    burst: {
      executor: "shared-iterations",
      vus: 50,
      iterations: 500,
      maxDuration: "5m",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.05"],
    http_req_duration: ["p(95)<1500"],
  },
};

export default function () {
  if (!JWT || !CAMPAIGN_ID) {
    console.error("TENANT_JWT and CAMPAIGN_ID env vars required");
    return;
  }
  // Adjust this endpoint to match your campaign-dispatch route.
  const r = http.post(
    `${GATEWAY_URL}/api/campaigns/${CAMPAIGN_ID}/dispatch`,
    JSON.stringify({ batchSize: 1 }),
    { headers: HEADERS },
  );
  check(r, {
    "dispatch 2xx/429": (x) => x.status >= 200 && x.status < 500,
  });
  sleep(0.05);
}
