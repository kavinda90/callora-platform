/**
 * CAL-067 — a small server wired like a service ("shared") or like the gateway
 * ("gateway"), run by crash-guard-process.test.ts in a process of its own.
 * Prints "PORT <n>" once listening. Never runs longer than a minute.
 */
import express, { type Express } from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { guardApp } from "../../services/api-gateway/src/crashGuard";
import { initSentry, sentryErrorHandler } from "../../services/api-gateway/src/observability";
import { wireObservabilityFront } from "../../shared/src/observability/wire";
import { registry } from "../../shared/src/observability/metrics";

const [variant, startup = "ok"] = process.argv.slice(2);
const MARKER = "MARKER-child-b42d";
// Joined here, because Sentry also sends the source lines around an error.
const SECRET = ["PRI", "VATE"].join("");
setTimeout(() => process.exit(3), 60_000).unref();

function wire(app: Express): () => void {
  if (variant === "gateway") {
    void initSentry("fixture");
    return guardApp(app, "fixture", (r) => console.error(JSON.stringify(r)), sentryErrorHandler);
  }
  return wireObservabilityFront(app, "fixture");
}

// Synchronous top to bottom, like a compiled entry point.
const app = express();
const finish = wire(app);
app.get("/ping", (_req, res) => {
  // Sentry hooks into requests when `http` is next loaded after it has started,
  // as services do when they load a vendor SDK late.
  require("http");
  // Also the "vendor" of the request below.
  if (_req.headers["sentry-trace"] || _req.headers.baggage) console.log("VENDOR-GOT-TRACE-HEADERS");
  res.json({
    rejection: process.listenerCount("unhandledRejection"),
    exception: process.listenerCount("uncaughtException"),
  });
});
app.get("/rejection", (_req, res) => {
  void Promise.reject(new TypeError(`${MARKER} rejection`));
  res.end("ok");
});
app.get("/exception", (_req, res) => {
  setTimeout(() => {
    throw new RangeError(`${MARKER} exception`);
  }, 1);
  res.end("ok");
});
app.get("/failing-request", async () => {
  throw new SyntaxError(`${MARKER} request`);
});
// CAL-114: all of this is confidential, and Sentry's own hooks see all of it.
app.post("/private-request/:id", express.json(), async (req, res) => {
  console.log(`${SECRET}-log for ${req.params.id}`);
  const port = (server.address() as AddressInfo).port;
  await new Promise((r) => http.get(`http://127.0.0.1:${port}/ping?key=${SECRET}-vendor-key`, (m) => m.resume().on("end", r)));
  if (req.query.fail) throw new SyntaxError("private-request failed");
  res.end("ok");
});
app.get("/metrics", async (_req, res) => {
  res.end(await registry.metrics());
});
finish();

if (startup === "throws") throw new Error("startup failed");
const server = app.listen(Number(process.env.PORT ?? 0), () => {
  console.log(`PORT ${(server.address() as AddressInfo | null)?.port}`);
});
