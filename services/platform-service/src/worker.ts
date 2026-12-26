// Platform-service worker entrypoint. Boots BullMQ workers + scheduled jobs
// owned by platform-service (currently: anomaly detection).
//
// Run alongside the HTTP server in production:
//   node dist/worker.js
//
// Kept as a separate process so worker concurrency / restarts do not affect
// the admin-facing HTTP API.

import "dotenv/config";
import { startOtel, installProcessHandlers } from "@callora/shared";
if (process.env.NODE_ENV !== "test") {
  startOtel({ serviceName: "platform-service-worker" });
}

import { startAnomalyWorker } from "./risk/anomalyWorker.js";

startAnomalyWorker(); // its watchWorker also closes it on SIGTERM (CAL-081)
// CAL-067: no server here, so attach after startup (which still exits on failure).
installProcessHandlers("platform-service-worker");

console.log("[Callora] platform-service worker started (anomaly scanner)");
