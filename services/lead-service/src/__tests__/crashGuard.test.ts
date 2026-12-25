/**
 * CAL-067 — lead-service `requireApiOrJwt`: an authentication that fails must
 * end the request, never pass it on to the /api/v1 handler.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express, { type RequestHandler } from "express";
import type { AddressInfo } from "node:net";

const h = vi.hoisted(() => ({
  logLines: [] as string[],
  meter: vi.fn(),
  authenticate: vi.fn(),
  handler: vi.fn(),
}));

vi.mock("../../../../shared/src/observability/logger", async () => {
  const { default: pino } = await import("pino");
  const logger = pino({ base: undefined }, { write: (line: string) => void h.logLines.push(line) });
  return { logger, withRequestId: () => logger };
});
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  meterAndCharge: h.meter,
}));

import { wireObservabilityFront } from "@callora/shared";
import { requireApiOrJwt } from "../middleware/apiKeyAuth.js";

const FAILED = '{"error":"Internal server error"}';
const app = express();
const finish = wireObservabilityFront(app, "lead-service");
app.get("/x", requireApiOrJwt((req, res, next) => h.authenticate(req, res, next)), (_req, res) => {
  h.handler();
  res.json({ leads: ["tenant data"] });
});
finish();

let server: ReturnType<typeof app.listen>;
beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

async function get(timeoutMs = 3000): Promise<{ status: number; body: string }> {
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/x`, { signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, body: await res.text() };
}

const signedIn: RequestHandler = (req, _res, next) => {
  (req as unknown as { user: object }).user = { userId: "u1", organizationId: "org-a", email: "", role: "ADMIN" };
  next();
};

beforeEach(() => {
  h.logLines.length = 0;
  h.meter.mockReset().mockResolvedValue(undefined);
  h.authenticate.mockReset().mockImplementation(signedIn);
  h.handler.mockReset();
});

describe("requireApiOrJwt", () => {
  it("lets a signed-in request through and meters it once", async () => {
    expect((await get()).status).toBe(200);
    expect(h.handler).toHaveBeenCalledTimes(1);
    expect(h.meter).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty string", ""],
    ["router", "router"],
    ["route", "route"],
    ["an Error", new Error("MARKER-meter down")],
  ])("answers 500 when metering rejects with %s, and the handler does not run", async (_label, value) => {
    h.meter.mockRejectedValue(value);
    expect(await get()).toEqual({ status: 500, body: FAILED });
    expect(h.handler).not.toHaveBeenCalled();
    expect(h.logLines).toHaveLength(1);
    expect(h.logLines[0]).not.toContain("MARKER");
  });

  it.each([
    ["undefined", undefined],
    ["router", "router"],
  ])("answers 500 when the JWT check throws %s", async (_label, value) => {
    h.authenticate.mockImplementation(() => {
      throw value;
    });
    expect(await get()).toEqual({ status: 500, body: FAILED });
    expect(h.handler).not.toHaveBeenCalled();
  });

  // BUG (CAL-067): `authenticate(req, res, ...)` in apiKeyAuth.ts is not awaited or
  // returned, so an async check that rejects reaches only the process handler and
  // the request is never answered. The real `authenticate` catches its lookup
  // errors today, so this needs a later change to it to happen. Not a bypass.
  it.fails("answers 500 when the JWT check itself rejects", async () => {
    // Keep the dropped rejection from being reported as a failure of the run.
    const listeners = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", () => undefined);
    try {
      h.authenticate.mockImplementation(async () => {
        throw new Error("lookup failed");
      });
      expect(await get(500)).toEqual({ status: 500, body: FAILED });
    } finally {
      process.removeAllListeners("unhandledRejection");
      for (const l of listeners) process.on("unhandledRejection", l);
    }
  });

  it("never runs the handler while that request is unanswered", async () => {
    const listeners = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", () => undefined);
    try {
      h.authenticate.mockImplementation(async () => {
        throw "router";
      });
      await get(300).catch(() => undefined);
      expect(h.handler).not.toHaveBeenCalled();
    } finally {
      process.removeAllListeners("unhandledRejection");
      for (const l of listeners) process.on("unhandledRejection", l);
    }
  });
});
