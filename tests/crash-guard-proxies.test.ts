/**
 * CAL-067 — the proxies in edge and the gateway: an upstream that is down gives a
 * 504, one that dies mid-answer ends the client's connection, and both stay up.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express, { type Express } from "express";
import { EventEmitter } from "node:events";
import http from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { ROOT, request, serve } from "./_helpers/crash-guard";

vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    NEXTAUTH_SECRET: "test-nextauth-secret-0123456789abcdef",
    PLATFORM_JWT_SECRET: "test-platform-secret-0123456789abcdef",
  });
  delete process.env.SENTRY_DSN;
});
vi.mock("../shared/src/observability/logger", () => {
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, child: () => logger };
  return { logger, withRequestId: () => logger };
});
// The in-process apps of the edge bundle are not under test here.
vi.mock("../services/auth-service/src/app", async () => {
  const { default: express } = await import("express");
  const router = () => express.Router();
  return { createApp: () => express(), developerKeysRouter: router(), meRouter: router(), auditLogRouter: router() };
});
vi.mock("../services/platform-service/src/app", async () => {
  const { default: express } = await import("express");
  return { createApp: () => express() };
});

let mode: "whole" | "chunked" | "fixed" = "whole";
const upstream = http.createServer((req, res) => {
  req.resume();
  if (mode === "whole") return res.end("upstream ok");
  res.writeHead(200, mode === "fixed" ? { "content-length": "1000" } : {});
  res.write("partial");
  setTimeout(() => res.destroy(), 50);
});

const URL_VARS = [
  "CORE_BUNDLE_URL", "IO_BUNDLE_URL",
  "AUTH_SERVICE_URL", "CAMPAIGN_SERVICE_URL", "LEAD_SERVICE_URL", "CALLING_SERVICE_URL", "CRM_SERVICE_URL",
  "BILLING_SERVICE_URL", "PLATFORM_SERVICE_URL", "NOTIFICATION_SERVICE_URL", "ANALYTICS_SERVICE_URL",
];

async function buildApp(entry: string): Promise<Express> {
  const proto = express.application as unknown as { listen: unknown };
  const { listen } = proto;
  let app: Express | undefined;
  proto.listen = function (this: Express) {
    app = this;
    return new EventEmitter();
  };
  try {
    await import(/* @vite-ignore */ join(ROOT, entry));
  } finally {
    proto.listen = listen;
  }
  return app!;
}

const gateways: Record<string, { entry: string; paths: [method: string, path: string][] }> = {
  edge: {
    entry: "bundles/edge/src/index.ts",
    // The raw-body Stripe proxy, and both uses of the shared tenant proxy.
    paths: [["POST", "/api/billing/webhook"], ["POST", "/api/vapi/webhook"], ["GET", "/api/v1/leads"], ["GET", "/api/email/x"]],
  },
  gateway: {
    entry: "services/api-gateway/src/index.ts",
    paths: [
      ["POST", "/api/billing/webhook"],
      ["POST", "/api/vapi/webhook"],
      ["POST", "/api/email/webhook/resend"],
      ["POST", "/api/ghl-webhook"],
      ["GET", "/api/platform/plans"],
      ["GET", "/api/v1/leads"],
    ],
  },
};

const servers: Record<string, Awaited<ReturnType<typeof serve>>> = {};

beforeAll(async () => {
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  for (const name of URL_VARS) process.env[name] = url;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  for (const [name, { entry }] of Object.entries(gateways)) servers[name] = await serve(await buildApp(entry));
}, 30_000);

afterAll(async () => {
  for (const server of Object.values(servers)) await server.close();
  upstream.closeAllConnections();
  upstream.close();
  vi.restoreAllMocks();
});

let client = 0;
const send = (name: string, method: string, path: string) =>
  request(servers[name].port, path, {
    method,
    headers: { "x-forwarded-for": `198.51.100.${++client}`, "content-type": "application/json" },
    body: method === "POST" ? "{}" : undefined,
    timeoutMs: 1000,
  });

const cases = Object.entries(gateways).flatMap(([name, { paths }]) =>
  paths.map(([method, path]) => [name, method, path] as const)
);

describe.each(cases)("%s proxy: %s %s", (name, method, path) => {
  it("passes a whole answer through", async () => {
    mode = "whole";
    expect(await send(name, method, path)).toMatchObject({ status: 200, body: "upstream ok", complete: true });
  });

  it.each(["chunked", "fixed"] as const)(
    "ends the client's connection within a second when a %s answer is cut off",
    async (framing) => {
      mode = framing;
      // send() rejects after 1000 ms if the client is left waiting.
      expect(await send(name, method, path)).toMatchObject({ status: 200, body: "partial", complete: false });
      mode = "whole";
      expect((await send(name, method, path)).status).toBe(200);
    }
  );
});

// Last: it takes the upstream away for good.
describe("with the upstream down", () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  beforeAll(() => {
    upstream.closeAllConnections();
    upstream.close();
  });

  it.each(cases)("%s answers a plain 504 on %s %s, and stays up", async (name, method, path) => {
    // Nothing about our own addresses or the path, which can hold a token (CAL-215).
    expect(await send(name, method, path)).toMatchObject({ status: 504, body: '{"error":"Service unavailable"}' });
    expect(logged.mock.lastCall).toEqual(["[proxy] upstream failed: ECONNREFUSED"]);
    expect((await request(servers[name].port, "/health")).status).toBe(200);
  });
});
