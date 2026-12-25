/**
 * CAL-067 — a small server wired like a service ("shared") or like the gateway
 * ("gateway"), run by crash-guard-process.test.ts in a process of its own.
 * Prints "PORT <n>" once listening. Never runs longer than a minute.
 */
import express, { type Express } from "express";
import type { AddressInfo } from "node:net";
import { guardApp } from "../../services/api-gateway/src/crashGuard";
import { initSentry, sentryErrorHandler } from "../../services/api-gateway/src/observability";
import { wireObservabilityFront } from "../../shared/src/observability/wire";
import { registry } from "../../shared/src/observability/metrics";

const [variant, startup = "ok"] = process.argv.slice(2);
const MARKER = "MARKER-child-b42d";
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
app.get("/metrics", async (_req, res) => {
  res.end(await registry.metrics());
});
finish();

if (startup === "throws") throw new Error("startup failed");
const server = app.listen(Number(process.env.PORT ?? 0), () => {
  console.log(`PORT ${(server.address() as AddressInfo | null)?.port}`);
});
