/**
 * CAL-070 test 2: no call is dialled for an organisation that is being deleted,
 * on both call routes, in real and sandbox mode, and for the demo call. Every
 * refusal has an unmarked control with the same input.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import express from "express";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";

const hours = vi.hoisted(() => ({ now: new Date("2027-01-15T20:00:00Z") }));
vi.mock("@callora/shared", async () => (await import("./helpers/closedOrg")).sharedMock());
vi.mock("../../../../shared/src/prisma/index.ts", async () => {
  const { db } = await import("./helpers/closedOrg");
  return { default: db.prisma, prisma: db.prisma };
});
// The real calling hours, at the time a case sets (CAL-090).
vi.mock("../compliance/callingHours.js", async () => {
  const real = await vi.importActual<typeof import("../compliance/callingHours")>("../compliance/callingHours");
  return {
    ...real,
    assertCallingHours: (phone: string, state: string | null) => real.assertCallingHours(phone, state, hours.now),
  };
});
vi.mock("axios", async () => ({ default: (await import("./helpers/closedOrg")).axiosMock }));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "test-key" }));
vi.mock("../lib/queue.js", () => ({ callQueue: { add: vi.fn() }, redisConnection: {} }));
vi.mock("../lib/numberQueue.js", () => ({ numbersQueue: { add: vi.fn() } }));

import {
  db, vendor, logs, ORG, LEAD_PHONE, AUTH_SECRET,
  resetWorld, mark, failOrgLookup, logText, serve, axiosMock, spend,
} from "./helpers/closedOrg";
import internalRouter from "../routes/internal.js";
import demoRouter from "../routes/demo.js";
import { VapiService } from "../services/vapi.js";

let app: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
  app = await serve((a) => {
    a.use(express.json());
    a.use("/internal", internalRouter);
    a.use("/api/demo", demoRouter);
  });
});
afterAll(() => app.close());

beforeEach(() => {
  delete process.env.INTERNAL_SERVICE_TOKEN;
  resetWorld();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const orgConfig = { aiCallerName: "Alex", aiCallerCompany: "Acme", aiCallerPhone: "", aiSystemPrompt: "Be helpful." };
const sandbox = (on: boolean) => void (db.row("organization", ORG).sandboxMode = on);
const VAPI_DIAL = "axios.post https://api.vapi.ai/call";

const ROUTES = [
  ["/internal/call", { leadId: "lead-1", organizationId: ORG, aiSystemPrompt: "Be helpful." }],
  // A number that already has a consented lead: the stub lead for a new one has no consent.
  ["/internal/outreach-call", { organizationId: ORG, phone: LEAD_PHONE, source: { kind: "outreach", recipientId: "r1", sequenceId: "seq-1", step: 0 } }],
] as const;

describe.each(ROUTES)("POST %s", (path, body) => {
  describe.each([
    ["real", false],
    ["sandbox", true],
  ])("%s mode", (_mode, isSandbox) => {
    beforeEach(() => sandbox(isSandbox));
    // The sandbox simulator waits 30 s; keep it from outliving the test.
    beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout"] }));

    it("marked: 429, no vendor request, nothing written or charged", async () => {
      mark();
      const res = await app.post(path, body);
      expect(res.status).toBe(429);
      expect(res.body.error).toBe("quota_exceeded");
      expect(vendor).toEqual([]);
      expect(db.writes).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("control: not marked, the call is placed", async () => {
      const res = await app.post(path, body);
      expect(res.status).toBe(200);
      expect(db.written()).toContain("callLog.upsert");
      if (isSandbox) {
        expect(res.body.vapiCallId).toMatch(/^sandbox_/);
        expect(vendor).toEqual([]);
        expect(vi.getTimerCount()).toBe(1);
      } else {
        expect(vendor).toEqual([VAPI_DIAL]);
        expect(db.written()).toContain("usageRecord.updateMany");
      }
    });
  });

  it("a failed organisation lookup stops the dial", async () => {
    failOrgLookup();
    const res = await app.post(path, body);
    expect(res.status).toBe(500);
    expect(vendor).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it("another organisation being marked does not stop this one", async () => {
    db.seed("organization", { id: "org-b", gdprDeletedAt: new Date() });
    expect((await app.post(path, body)).status).toBe(200);
    expect(vendor).toEqual([VAPI_DIAL]);
  });

  it("logs no phone number on a refusal or a failed lookup", async () => {
    mark();
    await app.post(path, body);
    db.row("organization", ORG).gdprDeletedAt = null;
    failOrgLookup();
    await app.post(path, body);
    expect(logText()).not.toMatch(/415555\d{4}/);
  });
});

describe("/internal/outreach-call stub records", () => {
  const body = { organizationId: ORG, phone: "+14155553000", source: { kind: "outreach", sequenceId: "seq-1", step: 0 } };

  it("marked: no stub campaign and no stub lead", async () => {
    mark();
    await app.post("/internal/outreach-call", body);
    expect(db.table("campaign").map((c) => c.id)).toEqual(["camp-1"]);
    expect(db.table("lead").map((l) => l.id)).toEqual(["lead-1"]);
  });

  it("control: not marked, both are created, and the consent check still refuses the new lead", async () => {
    const res = await app.post("/internal/outreach-call", body);
    expect(res.status).toBe(451);
    expect(res.body.error).toBe("consent_required");
    expect(vendor).toEqual([]);
    expect(db.table("campaign")).toContainEqual(expect.objectContaining({ name: "__outreach__" }));
    expect(db.table("campaign")).toHaveLength(2);
    expect(db.table("lead")).toHaveLength(2);
  });
});

describe("the mark is checked first; consent and do-not-call are unchanged", () => {
  const dial = () => app.post("/internal/call", ROUTES[0][1]);
  const lead = () => db.row("lead", "lead-1");
  const BLOCKS: [string, () => void, string][] = [
    ["no consent", () => void (lead().consentGiven = false), "consent_required"],
    ["doNotCall", () => void (lead().doNotCall = true), "dnc_blocked"],
    ["the platform do-not-call list", () => db.seed("dncEntry", { id: "d1", phoneE164: LEAD_PHONE, source: "x", expiresAt: null }), "dnc_blocked"],
    [
      "the tenant do-not-call list",
      () =>
        db.seed("dNCEntry", {
          id: "d2",
          organizationId: ORG,
          source: "x",
          phoneHash: crypto.createHash("sha256").update(`test-pepper|${LEAD_PHONE}`).digest("hex"),
        }),
      "dnc_blocked",
    ],
  ];

  it.each([
    ["/internal/call", ROUTES[0][1]],
    ["/internal/outreach-call", { organizationId: ORG, phone: LEAD_PHONE, source: { kind: "outreach", sequenceId: "seq-1", step: 0 } }],
  ])("%s: a do-not-call list that can't be read blocks, but not for good", async (path, body) => {
    lead().consentGiven = true;
    db.failures.set("dncEntry.findMany", new Error("down"));
    const res = await app.post(path, body);
    expect(res).toMatchObject({ status: 503, body: { error: "compliance_check_failed" } });
    expect(vendor).toEqual([]);
  });

  it.each(BLOCKS)("not marked: %s still blocks with 451 before any request or charge", async (_name, block, error) => {
    block();
    const res = await dial();
    expect(res.status).toBe(451);
    expect(res.body.error).toBe(error);
    expect(vendor).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it.each(BLOCKS)("marked and %s: refused as closed, without reading the lists", async (_name, block) => {
    block();
    mark();
    const res = await dial();
    expect(res.status).toBe(429);
    expect(db.reads.map((r) => r.model)).not.toContain("dncEntry");
    expect(vendor).toEqual([]);
    expect(db.writes).toEqual([]);
  });
});

describe("sandbox simulator, organisation marked after the dial", () => {
  async function simulate(markAfterDial: boolean) {
    sandbox(true);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    vi.spyOn(Math, "random").mockReturnValue(0); // the sample that books a meeting
    const { vapiCallId } = await new VapiService().initiateCall(LEAD_PHONE, "Biz", orgConfig, ORG, "lead-1");
    db.seed("callLog", { id: "cl-1", vapiCallId, leadId: "lead-1", status: "IN_PROGRESS" });
    if (markAfterDial) mark();
    await vi.advanceTimersByTimeAsync(30_000);
    return db.table("callLog")[0];
  }

  it("marked: the call is closed and no words or lead change are stored", async () => {
    const log = await simulate(true);
    expect(log.status).toBe("COMPLETED");
    expect(log).not.toHaveProperty("transcript");
    expect(log).not.toHaveProperty("summary");
    expect(db.written()).toEqual(["callLog.update"]);
  });

  it("control: not marked, the transcript is stored and the lead updated", async () => {
    const log = await simulate(false);
    expect(log.transcript).toContain("Acme Plumbing");
    expect(log.summary).toBeTruthy();
    expect(db.written()).toContain("lead.update");
  });
});

describe("POST /api/demo/call", () => {
  const body = { phone: "+14155554000", name: "Demo Co" };
  const auth = () => ({
    authorization: `Bearer ${jwt.sign(
      { userId: "user-a", organizationId: ORG, email: "a@acme.test", role: "ADMIN", tokenVersion: 0 },
      AUTH_SECRET
    )}`,
  });

  beforeEach(() => {
    db.seed("user", { id: "user-a", organizationId: ORG, role: "ADMIN", tokenVersion: 0, emailVerified: true });
    // The route polls the vendor every few seconds; don't wait.
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      real(fn, ms === 3000 || ms === 5000 ? 0 : ms)) as typeof setTimeout);
  });

  const dialThenMark = () =>
    axiosMock.post.mockImplementation(async (url: string) => {
      vendor.push(`axios.post ${url}`);
      mark();
      return { data: { id: "vapi-call-1" } };
    });

  it("marked before the request: 402, no vendor request, nothing written", async () => {
    mark();
    const res = await app.post("/api/demo/call", body, auth());
    expect(res.status).toBe(402);
    expect(vendor).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it("marked during the call: 402 and no result is stored or sent to qualification", async () => {
    dialThenMark();
    const res = await app.post("/api/demo/call", body, auth());
    expect(res.status).toBe(402);
    expect(res.text).not.toContain("WORDS");
    // Only the row written at the start, which holds no words (CAL-093).
    expect(db.written()).not.toContain("callLog.upsert");
    expect(db.table("callLog")).toEqual([expect.objectContaining({ status: "IN_PROGRESS", duration: 0 })]);
    expect(db.written()).not.toContain("lead.update");
    expect(vendor.filter((v) => v.includes("/internal/qualify"))).toEqual([]);
    expect(JSON.stringify(db.writes)).not.toContain("WORDS");
    expect(logText()).not.toContain("WORDS");
  });

  it.each([
    ["the webhook saved the result", "COMPLETED", "User: WORDS-real", 41],
    ["no result came either", "FAILED", "Timeout waiting for call to end.", 0],
  ])("Vapi never says how the call ended, %s (CAL-100)", async (_what, status, transcript, duration) => {
    axiosMock.get.mockImplementation(async () => {
      if (status === "COMPLETED") Object.assign(db.table("callLog")[0], { status, transcript, duration, summary: "A chat" });
      return { data: { status: "in-progress" } };
    });
    const res = await app.post("/api/demo/call", body, auth());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status, transcript });
    expect(db.table("callLog")).toEqual([expect.objectContaining({ status, transcript, duration })]);
  });

  it("outside calling hours: 409 that says when, and no call", async () => {
    hours.now = new Date("2027-01-15T15:00:00Z"); // 7:00 in California
    try {
      const res = await app.post("/api/demo/call", body, auth());
      expect(res.status).toBe(409);
      expect(res.body.explanation.replace(/\s/g, " ")).toBe(
        "It's outside calling hours for this number. You can call it from Friday, 8:00 AM PST.",
      );
      expect(vendor).toEqual([]);
    } finally {
      hours.now = new Date("2027-01-15T20:00:00Z");
    }
  });

  it("control: not marked, the result is stored and qualified", async () => {
    const res = await app.post("/api/demo/call", body, auth());
    expect(res.status).toBe(200);
    expect(res.body.transcript).toBe("WORDS-demo");
    expect(db.table("callLog")).toHaveLength(1);
    expect(db.table("callLog")[0]).toMatchObject({ transcript: "WORDS-demo", status: "COMPLETED" });
    expect(db.written()).toContain("lead.update");
    expect(vendor.filter((v) => v.includes("/internal/qualify"))).toHaveLength(1);
  });

  it("a poll with fewer fields doesn't overwrite what the webhook saved", async () => {
    axiosMock.get.mockImplementation(async () => {
      Object.assign(db.table("callLog")[0], { summary: "From webhook", cost: 0.12, duration: 61 });
      return { data: { status: "ended", endedReason: "voicemail" } };
    });
    await app.post("/api/demo/call", body, auth());
    expect(db.table("callLog")).toEqual([
      expect.objectContaining({ status: "VOICEMAIL", summary: "From webhook", cost: 0.12, duration: 61 }),
    ]);
  });

  it("a poll that times out leaves one record", async () => {
    axiosMock.get.mockImplementation(async () => ({ data: { status: "in-progress" } }));
    await app.post("/api/demo/call", body, auth());
    expect(db.table("callLog")).toEqual([expect.objectContaining({ status: "FAILED", vapiCallId: "vapi-call-1" })]);
  });

  it("in sandbox mode never asks Vapi, and costs no AI tokens", async () => {
    sandbox(true);
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      real(fn, ms === 30_000 ? 5 : ms === 3000 || ms === 5000 ? 1 : ms)) as typeof setTimeout);
    const res = await app.post("/api/demo/call", body, auth());
    expect(res.status).toBe(200);
    expect(vendor).toEqual([]);
    expect(db.table("callLog")).toEqual([expect.objectContaining({ status: "COMPLETED" })]);
  });
});

it("a sandbox dial logs no prospect phone number", async () => {
  sandbox(true);
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  await new VapiService().initiateCall(LEAD_PHONE, "Biz", orgConfig, ORG, "lead-1");
  expect(logs.length).toBeGreaterThan(0);
  expect(logText()).not.toContain(LEAD_PHONE);
});

// CAL-089 / CAL-093, through the real routes.
describe("who may be called", () => {
  const call = (leadId = "lead-1") => app.post("/internal/call", { leadId, organizationId: ORG, aiSystemPrompt: "x" });
  const outreach = (phone: string) =>
    app.post("/internal/outreach-call", { organizationId: ORG, phone, source: { kind: "outreach", recipientId: "r1", sequenceId: "seq-1", step: 0 } });
  const seedLead = (row: Record<string, unknown>) =>
    db.seed("lead", { organizationId: ORG, campaignId: "camp-1", businessName: "Other", consentGiven: true, doNotCall: false, ...row });
  const refused = (res: { status: number }) => {
    expect(res.status).toBe(451);
    expect(vendor).toEqual([]);
  };

  it("another lead's consent for the same number doesn't count", async () => {
    seedLead({ id: "lead-2", phone: LEAD_PHONE, consentGiven: false });
    refused(await call("lead-2"));
  });

  it.each(["(415) 555-2671", "4155552671", "1 415 555 2671"])(
    "an opt-out by the same person, typed as %s, blocks the call",
    async (typed) => {
      seedLead({ id: "lead-2", phone: typed, doNotCall: true });
      refused(await call());
      refused(await outreach(LEAD_PHONE));
    }
  );

  it("an opt-out at another organisation or for another number doesn't block", async () => {
    seedLead({ id: "lead-2", phone: "4155552671", doNotCall: true, organizationId: "org-b" });
    seedLead({ id: "lead-3", phone: "4155552672", doNotCall: true });
    expect((await call()).status).toBe(200);
  });

  it("outreach doesn't reuse the consent a demo call assumed", async () => {
    db.seed("campaign", { id: "camp-demo", organizationId: ORG, name: "__DEMO__" });
    seedLead({ id: "lead-demo", campaignId: "camp-demo", phone: "+14155554000" });
    refused(await outreach("+14155554000"));
  });

  it("a follow-up call doesn't reuse it either", async () => {
    db.seed("campaign", { id: "camp-demo", organizationId: ORG, name: "__DEMO__" });
    seedLead({ id: "lead-demo", campaignId: "camp-demo", phone: "+14155554000" });
    refused(await call("lead-demo"));
  });

  it("control: outreach calls a consented lead from another campaign", async () => {
    seedLead({ id: "lead-2", phone: "+14155554000" });
    expect((await outreach("+14155554000")).status).toBe(200);
    expect(vendor).toContain(VAPI_DIAL);
  });
});

describe("the spend cap (CAL-069)", () => {
  beforeEach(() => {
    db.seed("user", { id: "user-a", organizationId: ORG, role: "ADMIN", tokenVersion: 0, emailVerified: true });
    // The demo route polls the vendor every few seconds; don't wait.
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      real(fn, ms === 3000 || ms === 5000 ? 0 : ms)) as typeof setTimeout);
  });
  const DEMO = "/api/demo/call";
  const demo = () => {
    const token = jwt.sign({ userId: "user-a", organizationId: ORG, email: "a@acme.test", role: "ADMIN", tokenVersion: 0 }, AUTH_SECRET);
    return app.post(DEMO, { phone: LEAD_PHONE, name: "Biz" }, { authorization: `Bearer ${token}` });
  };
  const ask = (path: string, body?: unknown) => (path === DEMO ? demo() : app.post(path, body as object));
  const PATHS: [string, unknown?][] = [...ROUTES.map(([path, body]): [string, unknown] => [path, body]), [DEMO]];

  describe.each(PATHS)("%s", (path, body) => {
    it.each([
      ["reached", async () => new (await import("@callora/shared")).SpendCapRefusedError("x"), 429],
      ["impossible to check", async () => new (await import("@callora/shared")).SpendCapCheckError("x"), 503],
    ])("%s: no call, no claim and no charge", async (_label, error, status) => {
      spend.mockRejectedValue(await error());
      const res = await ask(path, body);
      expect(res.status).toBe(status);
      expect(vendor).toEqual([]);
      expect(db.written().filter((w) => /usageRecord|contactAttempt|callLog/.test(w))).toEqual([]);
    });

    it("is asked for this organisation, once per call", async () => {
      await ask(path, body);
      expect(spend.mock.calls).toEqual([[ORG, 50]]);
      expect(vendor).toContain(VAPI_DIAL);
    });
  });

  it("is not asked for a sandbox call or a refused lead", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    sandbox(true);
    await app.post(...(ROUTES[0] as unknown as [string, object]));
    sandbox(false);
    db.row("lead", "lead-1").consentGiven = false;
    await app.post(...(ROUTES[0] as unknown as [string, object]));
    expect(spend).not.toHaveBeenCalled();
  });
});
