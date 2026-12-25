/**
 * CAL-067 — calling-service, through its real createApp: requests that used to
 * end the process now get one error answer.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";

const SECRET = "vapi-webhook-test-secret";
const h = vi.hoisted(() => {
  process.env.VAPI_WEBHOOK_SECRET = "vapi-webhook-test-secret";
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  return {
    logLines: [] as string[],
    findCall: vi.fn(),
    upsertCall: vi.fn(),
    queueAdd: vi.fn(),
    upsertCalendar: vi.fn(),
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
    callLog: { findUnique: h.findCall, upsert: h.upsertCall },
    calendarConnection: { upsert: h.upsertCalendar },
  },
}));
vi.mock("bullmq", () => ({
  Queue: class {
    add = h.queueAdd;
  },
  Worker: class {},
}));
vi.mock("ioredis", () => {
  class Redis {
    on() {
      return this;
    }
  }
  return { Redis, default: Redis };
});
vi.mock("../services/calendarSync.js", () => ({ buildAuthorizeUrl: vi.fn(), exchangeCodeForTokens: h.exchange }));

import { createApp } from "../app.js";

const FAILED = '{"error":"Internal server error"}';
let port = 0;
let close: () => void;

beforeAll(async () => {
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
  close = () => {
    server.closeAllConnections();
    server.close();
  };
});
afterAll(() => close());
beforeEach(() => {
  h.logLines.length = 0;
  for (const spy of [h.findCall, h.upsertCall, h.queueAdd, h.upsertCalendar, h.exchange]) spy.mockReset();
});

async function send(path: string, init: RequestInit = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { ...init, signal: AbortSignal.timeout(3000) });
  return { status: res.status, body: await res.text() };
}

async function expectStillServing(): Promise<void> {
  expect((await send("/api/calendar-oauth/callback")).status).toBe(400);
}

function expectNothingRecorded(): void {
  expect(h.upsertCall).not.toHaveBeenCalled();
  expect(h.queueAdd).not.toHaveBeenCalled();
}

describe("calling-service createApp", () => {
  // Found by the CAL-068 review. CAL-080 will turn this into a 400, so either is right.
  it("answers a repeated calendar OAuth state with one error and no error text", async () => {
    const res = await send("/api/calendar-oauth/callback?code=a&state=a&state=b");

    expect([400, 500]).toContain(res.status);
    expect(res.body).not.toMatch(/TypeError|split|function|\s+at /i);
    if (res.status === 500) expect(res.body).toBe(FAILED);
    expect(h.exchange).not.toHaveBeenCalled();
    expect(h.upsertCalendar).not.toHaveBeenCalled();
    expect(h.logLines.length).toBeLessThanOrEqual(1);
    await expectStillServing();
  });

  it("answers 500 for a Vapi post with a signature header and no body", async () => {
    const res = await send("/api/vapi/webhook", { method: "POST", headers: { "x-vapi-signature": "ab" } });

    expect(res).toEqual({ status: 500, body: FAILED });
    expectNothingRecorded();
    expect(h.logLines).toHaveLength(1);
    expect(JSON.parse(h.logLines[0])).toMatchObject({ app: "calling-service", route: "/api/vapi/webhook" });
    await expectStillServing();
  });

  it.each([
    ["no signature", {}],
    ["a wrong signature", { "x-vapi-signature": "00".repeat(32) }],
  ])("keeps the 401 for %s", async (_label, headers) => {
    const res = await send("/api/vapi/webhook", {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json", ...(headers as Record<string, string>) },
    });
    expect(res).toEqual({ status: 401, body: '{"error":"Invalid webhook signature"}' });
    expectNothingRecorded();
  });

  it("answers 5xx when processing a signed event throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.findCall.mockRejectedValue(new Error("MARKER-db"));
    h.upsertCall.mockRejectedValue(new Error("MARKER-db"));
    const body = JSON.stringify({
      message: { type: "end-of-call-report", call: { id: "call-1" }, endedReason: "voicemail" },
    });

    const res = await send("/api/vapi/webhook", {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-vapi-signature": crypto.createHmac("sha256", SECRET).update(body).digest("hex"),
      },
    });

    expect(res.status).toBe(500);
    expect(res.body).not.toContain("MARKER");
    expect(h.queueAdd).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
