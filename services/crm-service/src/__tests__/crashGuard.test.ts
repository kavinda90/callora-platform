/**
 * CAL-067 — crm-service, through its real createApp: a handler that rejects gets
 * one generic error answer and the app keeps serving.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";

const SECRET = "ghl-shared-test-secret";
const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  return {
    logLines: [] as string[],
    findConnection: vi.fn(),
    createSyncEvent: vi.fn(),
    upsertConnection: vi.fn(),
    exchange: vi.fn(),
  };
});

vi.mock("../../../../shared/src/observability/logger", async () => {
  const { default: pino } = await import("pino");
  const logger = pino({ base: undefined }, { write: (line: string) => void h.logLines.push(line) });
  return { logger, withRequestId: () => logger };
});
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: {
    ghlConnection: { findFirst: h.findConnection, upsert: h.upsertConnection },
    ghlSyncEvent: { create: h.createSyncEvent },
  },
  getSecret: async (name: string) => (name === "GHL_WEBHOOK_SECRET" ? "ghl-shared-test-secret" : ""),
}));
vi.mock("bullmq", () => ({ Queue: class {}, Worker: class {} }));
vi.mock("ioredis", () => {
  class Redis {
    on() {
      return this;
    }
  }
  return { Redis, default: Redis };
});
vi.mock("../services/ghlClient.js", async () => ({
  ...(await vi.importActual<object>("../services/ghlClient.js")),
  exchangeCodeForTokens: h.exchange,
}));
// An injected router: every real handler of this one rejects.
vi.mock("../routes/tasks.js", async () => {
  const { default: express } = await import("express");
  const router = express.Router();
  router.get("/:id", async () => {
    throw new Error("MARKER-crm host=db.internal");
  });
  return { default: router };
});

import { createApp } from "../app.js";

const FAILED = '{"error":"Internal server error"}';
let port = 0;
const closers: (() => void)[] = [];

async function open(app: express.Express): Promise<number> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

async function send(path: string, init: RequestInit = {}, to = port) {
  const res = await fetch(`http://127.0.0.1:${to}${path}`, { ...init, signal: AbortSignal.timeout(3000) });
  return { status: res.status, body: await res.text() };
}

/** Another real route of the same app, still answering. */
async function expectStillServing(to = port): Promise<void> {
  expect((await send("/api/ghl-oauth/callback", {}, to)).status).toBe(400);
}

const event = JSON.stringify({ type: "SomethingElse", locationId: "loc-a", id: "x" });
const signed = (body: string) => ({
  method: "POST",
  body,
  headers: {
    "content-type": "application/json",
    "x-ghl-signature": crypto.createHmac("sha256", SECRET).update(body).digest("hex"),
  },
});

beforeAll(async () => {
  port = await open(createApp());
});
afterAll(() => closers.forEach((close) => close()));
beforeEach(() => {
  h.logLines.length = 0;
  h.findConnection.mockReset().mockResolvedValue({ organizationId: "org-a" });
  h.createSyncEvent.mockReset().mockResolvedValue({});
  h.upsertConnection.mockReset();
  h.exchange.mockReset();
});

describe("crm-service createApp", () => {
  it("answers 500 for a rejecting handler and serves the next request", async () => {
    expect(await send("/api/tasks/task-991")).toEqual({ status: 500, body: FAILED });
    expect(h.logLines).toHaveLength(1);
    expect(JSON.parse(h.logLines[0])).toMatchObject({ app: "crm-service", route: "/api/tasks/:id", status: 500 });
    expect(h.logLines[0]).not.toMatch(/MARKER|db\.internal|task-991/);
    await expectStillServing();
  });

  // Found by the CAL-068 review: a repeated parameter arrives as an array and
  // crashed the process. CAL-080 will turn this into a 400, so either is right.
  it("answers a repeated OAuth state with one error and no error text", async () => {
    const res = await send("/api/ghl-oauth/callback?code=a&state=a&state=b");

    expect([400, 500]).toContain(res.status);
    expect(res.body).not.toMatch(/TypeError|split|function|\s+at /i);
    if (res.status === 500) expect(res.body).toBe(FAILED);
    expect(h.exchange).not.toHaveBeenCalled();
    expect(h.upsertConnection).not.toHaveBeenCalled();
    expect(h.logLines.length).toBeLessThanOrEqual(1);
    await expectStillServing();
  });
});

describe("GHL webhook failures answer 5xx and record nothing", () => {
  it("processes a signed delivery when nothing fails", async () => {
    expect((await send("/api/ghl-webhook", signed(event))).status).toBe(200);
    expect(h.createSyncEvent).toHaveBeenCalledTimes(1);
  });

  it("answers 500 when the connection lookup fails, outside the handler's own try", async () => {
    h.findConnection.mockRejectedValue(new Error("MARKER-lookup"));
    expect(await send("/api/ghl-webhook", signed(event))).toEqual({ status: 500, body: FAILED });
    expect(h.createSyncEvent).not.toHaveBeenCalled();
    expect(h.logLines.join("")).not.toContain("MARKER");
  });

  it("answers 500, not 200, when the last write fails", async () => {
    h.createSyncEvent.mockRejectedValue(new Error("MARKER-write"));
    expect(await send("/api/ghl-webhook", signed(event))).toEqual({ status: 500, body: FAILED });
  });

  it("answers 500 when another parser has already read the body, as in the core bundle", async () => {
    const outer = express();
    outer.use(express.json());
    outer.use(createApp());
    const to = await open(outer);

    const res = await send("/api/ghl-webhook", signed(event), to);

    expect(res.status).toBe(500);
    expect(res.body).toBe(FAILED);
    expect(h.findConnection).not.toHaveBeenCalled();
    expect(h.createSyncEvent).not.toHaveBeenCalled();
    await expectStillServing(to);
  });

  it.each([
    ["no signature", {}],
    ["a wrong signature", { "x-ghl-signature": "00".repeat(32) }],
  ])("keeps the 401 for %s", async (_label, headers) => {
    const res = await send("/api/ghl-webhook", {
      method: "POST",
      body: event,
      headers: { "content-type": "application/json", ...(headers as Record<string, string>) },
    });
    expect(res).toEqual({ status: 401, body: '{"error":"invalid_signature"}' });
    expect(h.findConnection).not.toHaveBeenCalled();
  });
});
