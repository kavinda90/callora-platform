/**
 * CAL-070 test 2: number purchase, calendar callback, prompt shadow and number
 * reputation do nothing for an organisation that is being deleted. Every refusal
 * has an unmarked control with the same input.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import express from "express";
import crypto from "node:crypto";

const worker = vi.hoisted(() => ({ run: undefined as undefined | ((job: any) => Promise<unknown>) }));

process.env.SECRETS_ENCRYPTION_KEY = "ab".repeat(32);
vi.mock("@callora/shared", async () => (await import("./helpers/closedOrg")).sharedMock());
vi.mock("../../../../shared/src/prisma/index.ts", async () => {
  const { db } = await import("./helpers/closedOrg");
  return { default: db.prisma, prisma: db.prisma };
});
vi.mock("axios", async () => ({ default: (await import("./helpers/closedOrg")).axiosMock }));
vi.mock("@google/generative-ai", async () => (await import("./helpers/closedOrg")).geminiMock());
vi.mock("../lib/numberPurchases.js", () => ({ NUMBER_PURCHASES_ENABLED: true }));
vi.mock("../config.js", async () => {
  const { TWILIO } = await import("./helpers/numberVendors");
  return { getServiceSecret: async (name: string) => TWILIO[name] ?? "test-key" };
});
vi.mock("../lib/queue.js", () => ({ callQueue: { add: vi.fn() }, redisConnection: {} }));
vi.mock("../lib/numberQueue.js", () => ({ numbersQueue: { add: vi.fn() } }));
vi.mock("bullmq", async () => ({
  ...(await vi.importActual<object>("bullmq")),
  Worker: class {
    constructor(_queue: string, run: (job: any) => Promise<unknown>) {
      worker.run = run;
    }
  },
}));

import {
  db, vendor, ORG, AUTH_SECRET,
  resetWorld, mark, failOrgLookup, logText, serve, gemini, axiosMock,
} from "./helpers/closedOrg";
import { BUYING, numberVendors } from "./helpers/numberVendors";
import internalRouter from "../routes/internal.js";
import { calendarOauthRouter } from "../routes/callConfig.js";
import { provisionDedicated } from "../services/numberProvisioner.js";
import { startNumbersWorker } from "../workers/numbersWorker.js";
import { runShadow } from "../services/promptShadow.js";
import { runReputationCheck } from "../services/numberReputation.js";

// CAL-174's limits are tested in geminiLimits.test.ts; this budget allows every request.
const anyBudget = { next: async () => {}, record: async () => {} } as unknown as Parameters<typeof runShadow>[1];

let app: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
  app = await serve((a) => {
    a.use(express.json());
    a.use("/internal", internalRouter);
    a.use("/api/calendar-oauth", calendarOauthRouter);
  });
  startNumbersWorker();
});
afterAll(() => app.close());

beforeEach(() => {
  delete process.env.INTERNAL_SERVICE_TOKEN;
  delete process.env.NUMBER_PROVISIONING_MODE;
  resetWorld();
});
afterEach(() => vi.restoreAllMocks());

describe("number purchase", () => {
  beforeEach(() => {
    db.table("orgVapiNumber").length = 0;
    const numbers = numberVendors((request) => vendor.push(request));
    for (const m of ["request", "get", "post", "delete"] as const) axiosMock[m].mockImplementation(numbers.axios[m] as never);
  });

  const PATHS: [string, () => Promise<unknown>][] = [
    ["provisionDedicated, direct", () => provisionDedicated(ORG)],
    ["the queue worker", () => worker.run!({ name: "provision", data: { orgId: ORG, areaCode: "212" } })],
  ];

  describe.each(PATHS)("through %s", (_name, buy) => {
    it("marked: buys and writes nothing", async () => {
      mark();
      await expect(buy()).rejects.toThrow();
      expect(vendor).toEqual([]);
      expect(db.writes).toEqual([]);
    });

    it("control: not marked, a number is bought and stored", async () => {
      await buy();
      expect(vendor).toEqual(BUYING);
      expect(db.written()).toContain("orgVapiNumber.upsert");
      expect(db.written()).toContain("organization.update");
    });

    it("a failed organisation lookup stops the purchase", async () => {
      failOrgLookup();
      await expect(buy()).rejects.toThrow();
      expect(vendor).toEqual([]);
      expect(db.writes).toEqual([]);
      expect(logText()).not.toMatch(/415555\d{4}/);
    });
  });
});

describe("calendar OAuth callback", () => {
  function callback() {
    const body = Buffer.from(JSON.stringify({ organizationId: ORG, provider: "GOOGLE", ts: Date.now(), kind: "calendar", key: crypto.createHash("sha256").update("k").digest("base64url") })).toString("base64url");
    const sig = crypto.createHmac("sha256", AUTH_SECRET).update(body).digest("base64url");
    return app.get(`/api/calendar-oauth/callback?code=abc&state=${body}.${sig}`, { cookie: "callora_connect_calendar=k" });
  }

  it("marked: 403, the code is not exchanged and no connection is saved", async () => {
    mark();
    const res = await callback();
    expect(res.status).toBe(403);
    expect(vendor).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it("control: not marked, the code is exchanged and the connection saved", async () => {
    const res = await callback();
    expect(res.status).toBe(302);
    expect(vendor).toEqual(["fetch https://oauth2.googleapis.com/token"]);
    expect(db.written()).toEqual(["calendarConnection.upsert"]);
  });

  it("a failed organisation lookup stops the exchange", async () => {
    failOrgLookup();
    const res = await callback();
    expect(res.status).toBe(500);
    expect(vendor).toEqual([]);
    expect(db.writes).toEqual([]);
    expect(res.text).not.toContain("prisma");
  });
});

describe("prompt shadow run", () => {
  beforeEach(() => {
    db.seed("promptShadowRun", { id: "run-1", organizationId: ORG, variantId: "v1", daysBack: 30, filterIndustry: null, sampleSize: 5 });
    db.seed("promptVariant", { id: "v1", organizationId: ORG, body: "new prompt" });
    for (const n of [1, 2, 3]) db.seed("callLog", { id: `cl-${n}`, leadId: "lead-1", transcript: `WORDS-${n}` });
  });

  it("marked: sends no transcript to Gemini and stores no result", async () => {
    mark();
    await runShadow("run-1", anyBudget);
    expect(vendor).toEqual([]);
    expect(db.table("promptShadowResult")).toEqual([]);
  });

  it("control: not marked, every transcript is evaluated", async () => {
    await expect(runShadow("run-1", anyBudget)).resolves.toEqual({ status: "COMPLETED", total: 3 });
    expect(vendor).toEqual(Array(3).fill("gemini.generateContent"));
    expect(db.table("promptShadowResult")).toHaveLength(3);
  });

  it("marked during the run: nothing more is sent", async () => {
    gemini.generateContent.mockImplementation(async () => {
      vendor.push("gemini.generateContent");
      mark();
      return { response: { text: () => '{"estOutcome":"BOOKED","reason":"r"}' } };
    });
    await runShadow("run-1", anyBudget);
    expect(vendor).toEqual(["gemini.generateContent"]);
  });

  it("a failed organisation lookup sends nothing and logs no words", async () => {
    failOrgLookup();
    await expect(runShadow("run-1", anyBudget)).rejects.toThrow();
    expect(vendor).toEqual([]);
    expect(logText()).not.toContain("WORDS");
  });
});

describe("number reputation scan", () => {
  const lookups = (e164: string) => vendor.filter((v) => v.includes(encodeURIComponent(e164)));
  const mine = () => db.row("localPresenceNumber", "lp-1");

  beforeEach(() => {
    db.seed("organization", { id: "org-b", gdprDeletedAt: null });
    db.seed("localPresenceNumber", { id: "lp-b", organizationId: "org-b", areaCode: "212", status: "ACTIVE", e164: "+12125550111" });
  });

  it("marked: no lookup or write for its numbers; the other organisation is still checked", async () => {
    mark();
    await runReputationCheck();
    expect(lookups(mine().e164)).toEqual([]);
    expect(lookups("+12125550111")).toHaveLength(2);
    expect(db.writes.map((w) => w.args.where?.id ?? w.args.data?.numberId)).not.toContain("lp-1");
    expect(mine()).not.toHaveProperty("lastReputationAt");
  });

  it("control: not marked, its number is looked up and updated", async () => {
    await runReputationCheck();
    expect(lookups(mine().e164)).toHaveLength(2);
    expect(mine().lastReputationAt).toBeInstanceOf(Date);
  });

  it("a failed organisation lookup makes no vendor request", async () => {
    failOrgLookup();
    await runReputationCheck();
    expect(vendor).toEqual([]);
    expect(db.writes).toEqual([]);
  });
});
