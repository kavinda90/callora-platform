/**
 * CAL-070 test 2: no call is dialled for an organisation that is being deleted,
 * on both call routes, in real and sandbox mode, and for the demo call. Every
 * refusal has an unmarked control with the same input.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import express from "express";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";

const hours = vi.hoisted(() => {
  process.env.VAPI_WEBHOOK_SECRET = "closed-org-webhook-secret"; // helpers/closedOrg WEBHOOK_SECRET
  return { now: new Date("2027-01-15T20:00:00Z") };
});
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
import webhookRouter from "../routes/webhook.js";
import { callQueue } from "../lib/queue.js";
import { VapiService } from "../services/vapi.js";

let app: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
  app = await serve((a) => {
    a.use("/api/vapi", webhookRouter); // raw body, so before the JSON parser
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
  ["/internal/call", { leadId: "lead-1", organizationId: ORG, aiCallerCompany: "Acme", aiSystemPrompt: "Be helpful." }],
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
    await new VapiService().placeCall(LEAD_PHONE, "Biz", orgConfig, ORG, "lead-1", { kind: "demo", attempt: 0 });
    db.writes.length = 0;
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
  const start = () => app.post("/api/demo/call", body, auth());
  const result = (id: string) => app.get(`/api/demo/call/${id}`, auth());
  const end = () =>
    app.webhook({ type: "end-of-call-report", call: { id: "vapi-call-1" }, durationSeconds: 41, transcript: "User: WORDS-real", summary: "WORDS-sum" });
  /** The call log, as if made `ms` ago: its webhook is overdue. */
  const age = (ms: number) => {
    const at = new Date(Date.now() - ms);
    db.table("callLog")[0].createdAt = at;
    db.table("contactAttempt")[0].claimedAt = at;
  };
  const stillRunning = () => axiosMock.get.mockImplementation(async () => ({ data: { status: "in-progress" } }));

  beforeEach(() => {
    db.seed("user", { id: "user-a", organizationId: ORG, role: "ADMIN", tokenVersion: 0, emailVerified: true });
    vi.mocked(callQueue.add).mockClear();
  });

  const dialThenMark = () =>
    axiosMock.post.mockImplementation(async (url: string) => {
      vendor.push(`axios.post ${url}`);
      mark();
      return { data: { id: "vapi-call-1" } };
    });

  it("marked before the request: 402, no vendor request, nothing written", async () => {
    mark();
    const res = await start();
    expect(res.status).toBe(402);
    expect(vendor).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it("marked during the call: 402 and no result is stored or sent to qualification", async () => {
    dialThenMark();
    const { id } = (await start()).body;
    await end();
    const res = await result(id);
    expect(res.status).toBe(402);
    expect(res.text).not.toContain("WORDS");
    expect(vi.mocked(callQueue.add)).not.toHaveBeenCalled();
    expect(vendor.filter((v) => v.includes("/internal/qualify"))).toEqual([]);
    expect(JSON.stringify(db.writes)).not.toContain("WORDS");
    expect(logText()).not.toContain("WORDS");
  });

  it("Vapi never says how the call ended: nothing is written (CAL-100)", async () => {
    stillRunning();
    const { id } = (await start()).body;
    age(60_000);
    db.writes.length = 0;
    expect((await result(id)).body).toEqual({ state: "IN_PROGRESS" });
    age(16 * 60_000);
    expect((await result(id)).body.state).toBe("UNKNOWN");
    expect(db.writes).toEqual([]);
    expect(db.table("callLog")).toEqual([expect.objectContaining({ status: "IN_PROGRESS", vapiCallId: "vapi-call-1" })]);
  });

  it("Vapi can't say, but the webhook saved the result: it is shown (CAL-100)", async () => {
    stillRunning();
    const { id } = (await start()).body;
    await end();
    const res = await result(id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: "DONE", result: { status: "COMPLETED", transcript: "User: WORDS-real", durationSeconds: 41 } });
    expect(db.table("callLog")).toHaveLength(1);
  });

  it("outside calling hours: 409 that says when, and no call", async () => {
    hours.now = new Date("2027-01-15T15:00:00Z"); // 7:00 in California
    try {
      const res = await start();
      expect(res.status).toBe(409);
      expect(res.body.explanation.replace(/\s/g, " ")).toBe(
        "It's outside calling hours for this number. You can call it from Friday, 8:00 AM PST.",
      );
      expect(vendor).toEqual([]);
    } finally {
      hours.now = new Date("2027-01-15T20:00:00Z");
    }
  });

  it("control: not marked, the result is stored and queued for qualification", async () => {
    const started = await start();
    expect(started.status).toBe(202);
    await end();
    const res = await result(started.body.id);
    expect(res.body).toMatchObject({ state: "DONE", analyzing: true, result: { transcript: "User: WORDS-real" } });
    expect(db.table("callLog")).toEqual([expect.objectContaining({ transcript: "User: WORDS-real", status: "COMPLETED" })]);
    expect(vi.mocked(callQueue.add)).toHaveBeenCalledOnce();
    expect(vendor.filter((v) => v.includes("/internal/qualify"))).toEqual([]);
  });

  it("a read from Vapi with fewer fields doesn't overwrite what the webhook saved", async () => {
    const { id } = (await start()).body;
    age(60_000);
    axiosMock.get.mockImplementation(async () => {
      Object.assign(db.table("callLog")[0], { summary: "From webhook", cost: 0.12, duration: 61 });
      return { data: { status: "ended", endedReason: "voicemail" } };
    });
    await result(id);
    expect(db.table("callLog")).toEqual([
      expect.objectContaining({ status: "VOICEMAIL", summary: "From webhook", cost: 0.12, duration: 61 }),
    ]);
  });

  it("in sandbox mode never asks Vapi, and costs no AI tokens", async () => {
    sandbox(true);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const { id } = (await start()).body;
    await vi.advanceTimersByTimeAsync(30_000);
    const res = await result(id);
    expect(res.body).toMatchObject({ state: "DONE", analyzing: false });
    expect(vendor).toEqual([]);
    expect(vi.mocked(callQueue.add)).not.toHaveBeenCalled();
    expect(db.table("callLog")).toEqual([expect.objectContaining({ status: "COMPLETED" })]);
    expect(db.table("lead").find((l) => l.id === id)).toMatchObject({ status: "CALLED" });
  });

  // The page chooses the id, so a lost answer can't lead to a second call.
  describe("an id chosen by the page", () => {
    const ID = "3f6c2b1e-8a4d-4c2a-9f1b-2d7e5a6c9b01";
    const send = (id: unknown) => app.post("/api/demo/call", { ...body, id }, auth());
    const dials = () => vendor.filter((v) => v === VAPI_DIAL);
    const BAD = { error: "Invalid 'id'", explanation: expect.any(String) };

    it("becomes the lead's id, and sent again starts nothing, also after the call ended", async () => {
      expect((await send(ID)).body).toEqual({ id: ID });
      await end();
      db.writes.length = 0;
      expect(await send(ID)).toMatchObject({ status: 202, body: { id: ID } });
      expect(db.writes).toEqual([]);
      expect(dials()).toHaveLength(1);
    });

    it("sent twice at once: one call, and the same answer", async () => {
      const [a, b] = await Promise.all([send(ID), send(ID)]);
      expect([a.status, b.status]).toEqual([202, 202]);
      expect([a.body, b.body]).toEqual([{ id: ID }, { id: ID }]);
      expect(dials()).toHaveLength(1);
      expect(db.table("contactAttempt")).toHaveLength(1);
    });

    it("another press while the call runs gets the running call's id", async () => {
      await send(ID);
      const res = await send("7b0e4d2a-1c5f-4e8b-b3a9-6f2d8c4e1a55");
      expect(res.body).toEqual({ id: ID, alreadyRunning: true });
      expect(dials()).toHaveLength(1);
    });

    it.each(["x", "", 5, null, `${ID} `])("that is no UUID (%j): 400 and nothing is written", async (id) => {
      const res = await send(id);
      expect(res).toMatchObject({ status: 400, body: BAD });
      expect(db.writes).toEqual([]);
    });

    it.each([
      ["another organisation's demo lead", "org-b", "__DEMO__"],
      ["a lead that is no demo", ORG, "Spring"],
    ])("of %s: the same 400, and no call", async (_what, organizationId, name) => {
      db.seed("campaign", { id: "camp-x", organizationId, name });
      db.seed("lead", { id: ID, organizationId, campaignId: "camp-x" });
      const res = await send(ID);
      expect(res).toMatchObject({ status: 400, body: BAD });
      expect(vendor).toEqual([]);
      expect(db.table("contactAttempt")).toEqual([]);
      const found = await result(ID);
      expect(found).toMatchObject({ status: 404, body: { explanation: "We found no demo call for this request." } });
    });
  });

  it("a refusal by the closed organisation's login check carries an explanation", async () => {
    mark();
    expect((await start()).body.explanation).toBeTruthy();
    expect((await result("x")).body.explanation).toBeTruthy();
  });

  describe("an answer within 8 seconds", () => {
    it("while Vapi is still asked; a later refusal is recorded and unhandled by nobody", async () => {
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      let fail: (err: unknown) => void = () => undefined;
      axiosMock.post.mockImplementation(
        () => new Promise((_resolve, reject) => void (fail = reject)),
      );
      const real = globalThis.setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
        real(fn, ms === 8_000 ? 20 : ms)) as typeof setTimeout);
      try {
        const res = await start();
        expect(res.status).toBe(202);
        expect(db.table("contactAttempt")[0].state).toBe("CLAIMED");
        fail(Object.assign(new Error("refused"), { isAxiosError: true, response: { status: 400 } }));
        await new Promise((resolve) => real(resolve, 20));
        expect(db.table("contactAttempt")[0].state).toBe("RELEASED");
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    });
  });
});

it("a sandbox dial logs no prospect phone number", async () => {
  sandbox(true);
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  await new VapiService().placeCall(LEAD_PHONE, "Biz", orgConfig, ORG, "lead-1", { kind: "demo", attempt: 0 });
  expect(logs.length).toBeGreaterThan(0);
  expect(logText()).not.toContain(LEAD_PHONE);
});

// CAL-089 / CAL-093, through the real routes.
describe("who may be called", () => {
  const call = (leadId = "lead-1") => app.post("/internal/call", { leadId, organizationId: ORG, aiCallerCompany: "Acme", aiSystemPrompt: "x" });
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
      expect(spend.mock.calls).toEqual([[ORG, 50, { action: "call" }]]);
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
