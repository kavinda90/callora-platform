/**
 * CAL-070 — POST /internal/qualify makes no Gemini request and no write for an
 * organisation that is being deleted. Real route, Gemini service and
 * `isOrgClosed` on a fake database.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { prisma } from "@callora/shared";
import internalRouter from "../routes/internal.js";

const h = vi.hoisted(() => ({
  gemini: vi.fn(async (_p: unknown) => ({
    response: {
      text: () => '{"sentiment":"POSITIVE","interestScore":90,"summary":"keen","nextSteps":"call","isQualified":true}',
      usageMetadata: { totalTokenCount: 12 },
    },
  })),
  getSecret: vi.fn(async (_name: string) => "dummy"),
}));

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    isOrgClosed: quota.isOrgClosed,
    meterAndCharge: quota.meterAndCharge,
    recordUsage: quota.recordUsage,
    QuotaExceededError: quota.QuotaExceededError,
    getSecret: h.getSecret,
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
  };
});
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: h.gemini };
    }
  },
}));

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  writes: string[];
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  row(model: string, id: string): Row | undefined;
  snapshot(): Record<string, Row[]>;
  failOnce(model: string, op: string): void;
}
const db = prisma as unknown as FakeDb;
let server: Server;
let url = "";
// billing-service's spend-cap check; requests to the test's own server go through.
const realFetch = globalThis.fetch;
vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
  input.endsWith("/internal/spend-cap/check") ? Promise.resolve(new Response("{}")) : realFetch(input, init),
);
const consoleSpies = (["log", "warn", "error", "info"] as const).map((m) =>
  vi.spyOn(console, m).mockImplementation(() => undefined),
);

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/internal", internalRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/qualify`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  db.reset();
  h.gemini.mockClear();
  h.getSecret.mockClear();
  consoleSpies.forEach((s) => s.mockClear());
  for (const [org, mark] of [["a", new Date()], ["b", null]] as const) {
    db.seed("plan", { id: `plan-${org}`, maxGeminiTokensPerMonth: null });
    db.seed("organization", { id: org, gdprDeletedAt: mark });
    db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
    db.seed("lead", { id: `lead-${org}`, organizationId: org, businessName: "Biz", status: "CALLED" });
  }
});

async function qualify(org: string) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ leadId: `lead-${org}`, organizationId: org, transcript: "Customer: yes, call me" }),
  });
  return { status: res.status, body: await res.json() };
}

describe("POST /internal/qualify", () => {
  it("marked: 409, no Gemini request, key read, usage or write", async () => {
    const before = db.snapshot();

    expect(await qualify("a")).toEqual({ status: 409, body: { error: "organization_closed" } });

    expect(h.gemini).not.toHaveBeenCalled();
    expect(h.getSecret).not.toHaveBeenCalled();
    expect(db.writes).toEqual([]);
    expect(db.snapshot()).toEqual(before);
  });

  it("control, unmarked: qualifies and writes the lead", async () => {
    expect((await qualify("b")).status).toBe(200);

    expect(h.gemini).toHaveBeenCalledTimes(1);
    expect(db.row("lead", "lead-b")).toMatchObject({ status: "QUALIFIED", interestScore: 90, notes: "keen" });
  });

  it("a failed lookup: 503, no Gemini request and no write", async () => {
    db.failOnce("organization", "findUnique");

    expect((await qualify("b")).status).toBe(503);

    expect(h.gemini).not.toHaveBeenCalled();
    expect(db.writes).toEqual([]);
    expect(inspect(consoleSpies.flatMap((s) => s.mock.calls), { depth: 6 })).not.toContain("yes, call me");
  });
});
