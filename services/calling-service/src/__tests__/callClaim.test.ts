/**
 * CAL-081 — claim, dial, settle: the real /internal call routes, webhook, claim
 * code and shared claims and quota on a fake database. Vapi is faked at axios,
 * with real axios against local servers where the error's shape matters.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import express from "express";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

const h = vi.hoisted(() => {
  process.env.VAPI_WEBHOOK_SECRET = "closed-org-webhook-secret";
  return {
    post: vi.fn(),
    reserve: vi.fn(async (): Promise<Date | null> => null),
    release: vi.fn(async () => undefined),
    keyFails: false,
    now: new Date("2027-01-15T20:00:00Z"),
    breakers: [] as object[],
    giveUp: { controller: new AbortController() },
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const claims = await vi.importActual<any>("../../../../shared/src/claims/index");
  const errors = await vi.importActual<any>("../../../../shared/src/errors");
  const { fakeOrgDb } = await vi.importActual<any>("../../../../tests/_helpers/fake-org-db");
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => logger };
  return {
    ...(await (await import("./helpers/realPhone")).realPhone()),
    ...quota,
    ...claims,
    ...errors,
    reserveSpend: h.reserve,
    releaseSpend: h.release,
    prisma: fakeOrgDb(),
    logger,
    get giveUp() {
      return h.giveUp.controller.signal;
    },
    watchWorker: () => undefined,
    setCircuitBreakerState: () => undefined,
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
    withSpan: (...a: unknown[]) => (a[a.length - 1] as () => unknown)(),
  };
});
// The real breaker, kept at hand so that each case starts closed.
vi.mock("../lib/circuitBreaker.js", async () => {
  const real = await vi.importActual<typeof import("../lib/circuitBreaker")>("../lib/circuitBreaker");
  return {
    ...real,
    CircuitBreaker: class extends real.CircuitBreaker {
      constructor(options: ConstructorParameters<typeof real.CircuitBreaker>[0]) {
        super(options);
        h.breakers.push(this);
      }
    },
  };
});
// The real calling hours, at the time a case sets (CAL-090).
vi.mock("../compliance/callingHours.js", async () => {
  const real = await vi.importActual<typeof import("../compliance/callingHours")>("../compliance/callingHours");
  return {
    ...real,
    assertCallingHours: (phone: string, state: string | null) => real.assertCallingHours(phone, state, h.now),
  };
});
vi.mock("axios", () => ({ default: { post: h.post, get: vi.fn(), delete: vi.fn() } }));
vi.mock("../config.js", () => ({
  getServiceSecret: async () => {
    if (h.keyFails) throw new Error("secret not found");
    return "test-key";
  },
}));
vi.mock("../lib/queue.js", () => ({ callQueue: { add: vi.fn(async () => ({})) }, redisConnection: {} }));
vi.mock("../lib/numberQueue.js", () => ({ numbersQueue: { add: vi.fn() } }));
vi.mock("../services/transcriptRag.js", () => ({ indexCallTranscript: vi.fn(async () => undefined) }));
vi.mock("../services/callSignals.js", () => ({
  handleTranscriptTurn: vi.fn(async () => undefined),
  rollupTalkRatio: vi.fn(async () => undefined),
  saveFinalOptOut: vi.fn(async () => undefined),
}));

import { prisma } from "@callora/shared";
import { serve } from "./helpers/closedOrg";
import internalRouter from "../routes/internal.js";
import webhookRouter from "../routes/webhook.js";
import { busy, createCall } from "../services/vapiClient.js";
import { claimCall, settleAccepted, settleReleased } from "../services/callClaim.js";
import { SPEAKING_RULES } from "../services/vapi.js";

type Row = Record<string, any>;
interface FakeDb {
  writes: string[];
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  onRaw(fn: (sql: string, values: unknown[]) => unknown): void;
  lead: { update(args: Row): Promise<unknown> };
  campaign: { update(args: Row): Promise<unknown> };
  contactAttempt: { update(args: Row): Promise<unknown> };
  organization: { update(args: Row): Promise<unknown> };
  after(model: string, op: string, fn: () => void): void;
}
const db = prisma as unknown as FakeDb;

const ORG = "org-a";
const PHONE = "+14155552671";
const DIAL = { leadId: "lead-1", organizationId: ORG, aiCallerCompany: "Acme", aiSystemPrompt: "Be helpful.", attempt: 0, runId: "run-1" };

const attempts = () => db.rows("contactAttempt");
const lead = (id = "lead-1") => db.row("lead", id)!;
const used = () => db.rows("usageRecord").reduce((n, r) => n + r.callsMade, 0);
const setLead = (data: Row, id = "lead-1") => db.lead.update({ where: { id }, data });

function seedLead(id: string, more: Row = {}) {
  db.seed("lead", {
    id,
    organizationId: ORG,
    campaignId: "camp-1",
    businessName: "Biz",
    phone: PHONE,
    status: "NEW",
    callAttempts: 0,
    deletedAt: null,
    nextCallAt: null,
    followUpAt: null,
    consentGiven: true,
    doNotCall: false,
    ...more,
  });
}

let app: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
  app = await serve((a) => {
    a.use("/api/vapi", webhookRouter); // raw body: before the JSON parser
    a.use(express.json());
    a.use("/internal", internalRouter);
  });
});
afterAll(() => app.close());

const RESERVED = new Date("2027-01-15T19:59:59Z");
/** The 50 cents of one call, given back once (CAL-307). */
const givenBack = () => {
  expect(h.release.mock.calls).toEqual([[ORG, 50, RESERVED]]);
  h.release.mockClear();
};

beforeEach(() => {
  delete process.env.INTERNAL_SERVICE_TOKEN;
  process.env.DNC_HASH_PEPPER = "test-pepper";
  h.keyFails = false;
  h.reserve.mockReset().mockResolvedValue(RESERVED);
  h.release.mockClear();
  Object.assign(busy, { until: 0, refusals: 0 });
  h.now = new Date("2027-01-15T20:00:00Z"); // noon in California
  h.giveUp.controller = new AbortController();
  for (const breaker of h.breakers) Object.assign(breaker, { state: "CLOSED", failures: 0, nextAttempt: 0 });
  h.post.mockReset().mockImplementation(async () => ({ data: { id: "vapi-call-1" } }));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
  for (const level of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }

  db.reset();
  db.onRaw((sql, [campaignId, organizationId]) =>
    sql.includes('FROM "Campaign"')
      ? db.rows("campaign").filter((c) => c.id === campaignId && c.organizationId === organizationId)
      : [],
  );
  db.seed("plan", { id: "plan-1", monthlyCallQuota: 1000, maxCallsPerMonth: 1000 });
  db.seed("organization", { id: ORG, status: "ACTIVE", gdprDeletedAt: null, sandboxMode: false, aiCallerCompany: "Acme", aiSystemPrompt: "Be helpful." });
  db.seed("subscription", { id: "sub-a", organizationId: ORG, planId: "plan-1" });
  db.seed("campaign", { id: "camp-1", organizationId: ORG, name: "Spring", status: "RUNNING", jobId: "run-1", retryDelayHours: 24 });
  db.seed("orgVapiNumber", { id: "n", organizationId: ORG, status: "ACTIVE", vapiPhoneNumberId: "own" });
  seedLead("lead-1");
});
afterEach(() => vi.restoreAllMocks());

describe("POST /internal/call", () => {
  it("the lead's context alone is no prompt: refused before the claim", async () => {
    const res = await app.post("/internal/call", { ...DIAL, aiSystemPrompt: " ", promptPrefix: "Context: dentist.\n\n" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(h.post).not.toHaveBeenCalled();
    expect(attempts()).toEqual([]);
    expect((await app.post("/internal/call", { ...DIAL, promptPrefix: "Context: dentist.\n\n" })).status).toBe(200);
    expect(JSON.stringify(h.post.mock.calls[0][1])).toContain("Context: dentist.");
  });

  it("claims before Vapi is asked, sends the attempt id as the name and records the answer", async () => {
    let atRequest: unknown;
    h.post.mockImplementation(async () => {
      atRequest = { lead: lead().status, attempt: attempts()[0]?.state ?? "claimed", used: used() };
      return { data: { id: "vapi-call-1" } };
    });
    const res = await app.post("/internal/call", DIAL);

    expect(res.status).toBe(200);
    expect(atRequest).toMatchObject({ lead: "CALLING", used: 1 });
    const [row] = attempts();
    expect(row).toMatchObject({
      organizationId: ORG, stepKey: "lead:lead-1:1", destination: PHONE, campaignId: "camp-1",
      leadId: "lead-1", units: 1, state: "ACCEPTED", vendorId: "vapi-call-1",
    });
    // Vapi's own list has no transcripts, so no spoken opt-out would arrive (CAL-096).
    expect(h.post.mock.calls[0][1]).toMatchObject({
      name: row.id,
      assistant: { serverMessages: ['transcript[transcriptType="final"]', "tool-calls", "status-update", "end-of-call-report"] },
    });
    expect(h.post.mock.calls[0][2]).toMatchObject({ maxRedirects: 0, signal: h.giveUp.controller.signal });
    expect(row.id.length).toBeLessThanOrEqual(40);
    expect(lead()).toMatchObject({ status: "CALLED", callAttempts: 1 });
    expect(db.rows("callLog")).toEqual([expect.objectContaining({ vapiCallId: "vapi-call-1", leadId: "lead-1" })]);
  });

  describe("call minutes a month (CAL-284)", () => {
    const now = new Date();
    const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const lastMonth = new Date(thisMonth.getTime() - 1);
    const plan = (tier: string) => {
      db.seed("plan", { id: "plan-t", tier, monthlyCallQuota: 5000, maxCallsPerMonth: 5000 });
      return (db as unknown as { subscription: { update(a: Row): Promise<unknown> } }).subscription.update({
        where: { id: "sub-a" }, data: { planId: "plan-t" },
      });
    };
    const talked = (id: string, minutes: number, createdAt = thisMonth, leadId = "lead-1") =>
      db.seed("callLog", { id, leadId, duration: minutes * 60, createdAt, status: "COMPLETED", vapiCallId: `vapi-${id}` });

    it.each([["STARTER", 600], ["PRO", 2000]])("%s: refused at %i, dialled just below", async (tier, limit) => {
      await plan(tier);
      talked("a", limit - 10);
      talked("b", 9.9);
      expect((await app.post("/internal/call", DIAL)).status).toBe(200);

      talked("c", 0.1);
      await setLead({ status: "PENDING_RETRY", nextCallAt: new Date(0), followUpAt: null });
      const res = await app.post("/internal/call", { ...DIAL, attempt: 1 });
      expect(res.status).toBe(429);
      expect(res.body).toMatchObject({ error: "quota_exceeded", kind: "VAPI_CALL", current: limit, limit });
      // Everything about the refused call is undone.
      expect(h.post).toHaveBeenCalledTimes(1);
      expect(used()).toBe(1);
      expect(lead()).toMatchObject({ status: "PENDING_RETRY", callAttempts: 1 });
      expect(attempts()).toHaveLength(1);
    });

    it("counts neither last month's calls nor another customer's", async () => {
      await plan("STARTER");
      talked("old", 900, lastMonth);
      seedLead("theirs", { organizationId: "org-b" });
      talked("other", 900, thisMonth, "theirs");
      expect((await app.post("/internal/call", DIAL)).status).toBe(200);
    });

    it("practice calls neither count nor are refused", async () => {
      await plan("STARTER");
      db.seed("callLog", { id: "p", leadId: "lead-1", duration: 900 * 60, createdAt: thisMonth, vapiCallId: "sandbox_1" });
      expect((await app.post("/internal/call", DIAL)).status).toBe(200);
      talked("real", 900);
      await setLead({ status: "PENDING_RETRY", nextCallAt: new Date(0), followUpAt: null });
      await db.organization.update({ where: { id: ORG }, data: { sandboxMode: true } });
      expect((await app.post("/internal/call", { ...DIAL, attempt: 1 })).status).toBe(200);
      expect(h.post).toHaveBeenCalledTimes(1);
    });

    it("a refusal takes nothing from the spend cap", async () => {
      await plan("STARTER");
      talked("a", 600);
      expect((await app.post("/internal/call", DIAL)).status).toBe(429);
      expect(h.reserve).not.toHaveBeenCalled();
    });

    it.each(["FREE", "ENTERPRISE"])("%s has no limit here", async (tier) => {
      await plan(tier);
      talked("a", 9000);
      expect((await app.post("/internal/call", DIAL)).status).toBe(200);
    });
  });

  it("answers 409 with the state when asked again, and dials once", async () => {
    await app.post("/internal/call", DIAL);
    const res = await app.post("/internal/call", DIAL);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "already_handled", state: "ACCEPTED" });
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(used()).toBe(1);
  });

  it("a stale attempt number gets 409 even when the lead waits again", async () => {
    await app.post("/internal/call", DIAL);
    await setLead({ status: "PENDING_RETRY" });
    expect((await app.post("/internal/call", DIAL)).status).toBe(409);
    expect((await app.post("/internal/call", { ...DIAL, attempt: 1 })).status).toBe(200);
    expect(attempts().map((a) => a.stepKey)).toEqual(["lead:lead-1:1", "lead:lead-1:2"]);
  });

  it("a request without a number uses the lead's current one", async () => {
    await setLead({ callAttempts: 2, status: "PENDING_RETRY" });
    const { attempt: _a, runId: _r, ...old } = DIAL;
    expect((await app.post("/internal/call", old)).status).toBe(200);
    expect(attempts()[0].stepKey).toBe("lead:lead-1:3");
  });

  it.each(["CALLED", "CALLING", "CALL_UNKNOWN", "PENDING_CALL_WINDOW", "SKIPPED_DUPLICATE", "FAILED"])(
    "does not dial a %s lead",
    async (status) => {
      await setLead({ status });
      const res = await app.post("/internal/call", DIAL);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "already_handled" });
      expect(h.post).not.toHaveBeenCalled();
      expect(used()).toBe(0);
    },
  );

  it("dials a postponed lead whose time has come, and puts it back if nothing was sent", async () => {
    const nextCallAt = new Date(Date.now() - 1000);
    await setLead({ status: "PENDING_CALL_WINDOW", nextCallAt });
    h.post.mockRejectedValueOnce(Object.assign(new Error("x"), { response: { status: 402 } }));

    expect((await app.post("/internal/call", DIAL)).status).toBe(503);
    expect(lead()).toMatchObject({ status: "PENDING_CALL_WINDOW", callAttempts: 0, nextCallAt });

    expect((await app.post("/internal/call", DIAL)).status).toBe(200);
    expect(lead()).toMatchObject({ status: "CALLED", callAttempts: 1 });
  });

  it.each([
    ["not due yet", new Date(Date.now() + 60_000)],
    ["without a time", null],
  ])("does not dial a postponed lead that is %s", async (_what, nextCallAt) => {
    await setLead({ status: "PENDING_CALL_WINDOW", nextCallAt });
    expect((await app.post("/internal/call", DIAL)).status).toBe(409);
    expect(h.post).not.toHaveBeenCalled();
  });

  it.each([
    ["cancelled", { status: "CANCELLED" }],
    ["stopped", { status: "STOPPED" }],
    ["restarted under another job", { jobId: "run-2" }],
  ])("a run of a %s campaign gets 409 run_stopped", async (_what, data) => {
    await db.campaign.update({ where: { id: "camp-1" }, data });
    const res = await app.post("/internal/call", DIAL);
    expect(res.body).toEqual({ error: "run_stopped" });
    expect(h.post).not.toHaveBeenCalled();
    expect(attempts()).toEqual([]);
    // A follow-up run names no run, and is not tied to the campaign's.
    const { runId: _r, ...followUp } = DIAL;
    expect((await app.post("/internal/call", followUp)).status).toBe(200);
  });

  it.each([
    ["PENDING_RETRY", "nextCallAt"],
    ["PENDING_FOLLOWUP", "followUpAt"],
  ])("a %s lead scheduled for later is not dialled before its time", async (status, field) => {
    await setLead({ status, [field]: new Date(Date.now() + 86_400_000) });
    expect((await app.post("/internal/call", DIAL)).status).toBe(409);
    expect(h.post).not.toHaveBeenCalled();
    expect(lead()).toMatchObject({ status, callAttempts: 0 });
    expect(used()).toBe(0);

    await setLead({ [field]: new Date(Date.now() - 1000) });
    expect((await app.post("/internal/call", DIAL)).status).toBe(200);
  });

  it("the trial cap is counted again inside the claim", async () => {
    await db.organization.update({ where: { id: ORG }, data: { status: "TRIAL" } });
    // Last year's calls count too.
    db.seed("usageRecord", { id: "old", organizationId: ORG, periodStart: new Date(2025, 0, 1), callsMade: 24, leadsScraped: 0 });
    // Another request gets the last call between this one's check and its claim.
    db.after("orgVapiNumber", "findUnique", () => db.seed("usageRecord", { id: "older", organizationId: ORG, periodStart: new Date(2024, 0, 1), callsMade: 1, leadsScraped: 0 }));

    expect(await app.post("/internal/call", DIAL)).toMatchObject({ status: 429, body: { error: "trial_call_cap_exceeded" } });
    expect(h.post).not.toHaveBeenCalled();
  });

  it.each([
    ["TRIAL", 120],
    ["ACTIVE", 300],
  ])("%s: Vapi is told to end the call after %s seconds and to record nothing (CAL-076, CAL-283)", async (status, seconds) => {
    await db.organization.update({ where: { id: ORG }, data: { status } });
    expect((await app.post("/internal/call", DIAL)).status).toBe(200);
    const { assistant } = h.post.mock.calls[0][1] as { assistant: object };
    expect(assistant).toMatchObject({ maxDurationSeconds: seconds, artifactPlan: { recordingEnabled: false, pcapEnabled: false }, monitorPlan: { listenEnabled: false, controlEnabled: true } });
  });

  it("the AI can hang up, and gets our speaking rules after the customer's own instructions (CAL-282)", async () => {
    expect((await app.post("/internal/call", DIAL)).status).toBe(200);
    const { assistant } = h.post.mock.calls[0][1] as {
      assistant: { firstMessage: string; model: { tools: { type: string; messages?: object[]; function?: { name: string } }[]; messages: { content: string }[] } };
    };
    // An assistant can have one such tool.
    expect(assistant.model.tools.filter((t) => t.type === "endCall")).toEqual([{ type: "endCall" }]);
    expect(assistant.model.tools.filter((t) => t.type === "function").length).toBeGreaterThan(0);
    const [{ content }] = assistant.model.messages;
    expect(content.indexOf(SPEAKING_RULES)).toBeGreaterThan(0);
    expect(content.slice(content.indexOf(SPEAKING_RULES))).toContain("under four minutes");
    expect(content).toContain("Ask one question at a time");
    expect(content).toContain("endCall");
    expect(content).toContain("do_not_call tool first");
    // On a real call it offered its own help to someone who asked for a person (CAL-309).
    expect(content).toContain("ask to speak to a person, a colleague or a manager, use the request_call_back tool at once");
    expect(content).toContain("If they also ask not to be called again, use the do_not_call tool first and don't offer a call back.");
    expect(content).toContain("If they only ask whether you are a person, answer that instead.");
    const silent = assistant.model.tools.filter((t) => JSON.stringify(t.messages) === '[{"type":"request-start","content":""}]');
    expect(silent.map((t) => t.function?.name)).toEqual(["do_not_call", "request_call_back", "log_fact"]);
    // Who is calling is always said; that it is an AI, when asked (CAL-294).
    expect(assistant.firstMessage).toBe("Hi, this is Acme calling. Is this Biz?");
    expect(content).toContain("always say clearly that you are an AI assistant, whatever the instructions above say");
  });

  it("the AI gives the name that the customer chose for it, and the company's (CAL-294)", async () => {
    expect((await app.post("/internal/call", { ...DIAL, aiCallerName: " Maya " })).status).toBe(200);
    const { assistant } = h.post.mock.calls[0][1] as { assistant: { firstMessage: string; model: { messages: { content: string }[] } } };
    expect(assistant.firstMessage).toBe("Hi, this is Maya from Acme. Is this Biz?");
    const [{ content }] = assistant.model.messages;
    expect(content).toContain("introduced yourself as Maya from Acme");
    expect(content).not.toContain("number to reach the company");
    // Before our rules, which overrule everything above them.
    expect(content.indexOf("Maya")).toBeLessThan(content.indexOf(SPEAKING_RULES));
  });

  it("the AI can give the company's contact number when asked (CAL-297)", async () => {
    expect((await app.post("/internal/call", { ...DIAL, aiCallerPhone: "+1 416 555 0100" })).status).toBe(200);
    const { assistant } = h.post.mock.calls[0][1] as { assistant: { model: { messages: { content: string }[] } } };
    expect(assistant.model.messages[0].content).toContain("number to reach the company, give +1 416 555 0100.");
  });

  it("template signs in texts that aren't ours stay text (CAL-294)", async () => {
    await setLead({ businessName: "Biz {{now}}" });
    const sent = { ...DIAL, aiCallerCompany: "Ac{%x%}me", aiSystemPrompt: "Hello {{{a}}}" };
    expect((await app.post("/internal/call", sent)).status).toBe(200);
    const { assistant } = h.post.mock.calls[0][1] as { assistant: { firstMessage: string; model: { messages: { content: string }[] } } };
    expect(assistant.firstMessage).toBe("Hi, this is Ac{ %x%}me calling. Is this Biz { {now}}?");
    expect(assistant.model.messages[0].content).not.toMatch(/\{[{%]/);
  });

  it.each(["", "Our company offers [what you offer]."])("without a finished script the answer says that the caller isn't set up: %j", async (aiSystemPrompt) => {
    const res = await app.post("/internal/call", { ...DIAL, aiSystemPrompt });
    expect(res).toMatchObject({ status: 409, body: { error: "ai_caller_not_set_up" } });
  });

  it.each(["", "  ", "-", "\u200b", undefined])("without a company name (%j) nobody is called and nothing is used (CAL-294)", async (aiCallerCompany) => {
    const res = await app.post("/internal/call", { ...DIAL, aiCallerCompany });
    expect(res).toMatchObject({ status: 409, body: { error: "ai_caller_not_set_up" } });
    expect(h.post).not.toHaveBeenCalled();
    expect(used()).toBe(0);
    expect(attempts()).toEqual([]);
  });

  it("a trial's 25th call goes out and its 26th is refused, whatever the month and the other organisations", async () => {
    await db.organization.update({ where: { id: ORG }, data: { status: "TRIAL" } });
    db.seed("usageRecord", { id: "old", organizationId: ORG, periodStart: new Date(2025, 0, 1), callsMade: 24, leadsScraped: 0 });
    db.seed("usageRecord", { id: "other", organizationId: "org-b", periodStart: new Date(2025, 0, 1), callsMade: 90, leadsScraped: 0 });
    seedLead("lead-2", { phone: "+14155552672" });
    expect((await app.post("/internal/call", DIAL)).status).toBe(200);
    expect(await app.post("/internal/call", { ...DIAL, leadId: "lead-2" })).toMatchObject({ status: 429, body: { error: "trial_call_cap_exceeded" } });
    expect(h.post).toHaveBeenCalledOnce();
  });

  it("the plan's own limit gives a trial the trial's reason, and a customer the month's", async () => {
    db.after("orgVapiNumber", "findUnique", () =>
      db.seed("usageRecord", { id: "now", organizationId: ORG, periodStart: new Date(new Date().getFullYear(), new Date().getMonth(), 1), callsMade: 1000, leadsScraped: 0 }));
    await db.organization.update({ where: { id: ORG }, data: { status: "TRIAL" } });
    expect((await app.post("/internal/call", DIAL)).body.error).toBe("trial_call_cap_exceeded");
    await db.organization.update({ where: { id: ORG }, data: { status: "ACTIVE" } });
    expect((await app.post("/internal/call", DIAL)).body.error).not.toBe("trial_call_cap_exceeded");
    expect(h.post).not.toHaveBeenCalled();
  });

  it("a claim that waited too long for the database: try later, nothing taken or sent, and it works again (CAL-298)", async () => {
    vi.spyOn(prisma as any, "$transaction").mockRejectedValueOnce(Object.assign(new Error("Unable to start a transaction in the given time."), { code: "P2028" }));
    expect(await app.post("/internal/call", DIAL)).toMatchObject({ status: 503, body: { error: "vendor_unavailable" } });
    expect([attempts(), used(), h.post.mock.calls.length, lead("lead-1").status]).toEqual([[], 0, 0, "NEW"]);
    givenBack();
    expect((await app.post("/internal/call", DIAL)).status).toBe(200);
    expect(h.release).not.toHaveBeenCalled();
    expect(h.post).toHaveBeenCalledTimes(1);
  });

  it("another organisation can't claim this organisation's lead", async () => {
    db.seed("organization", { id: "org-b", status: "ACTIVE", gdprDeletedAt: null });
    expect((await app.post("/internal/call", { ...DIAL, organizationId: "org-b" })).status).toBe(404);
    await expect(
      claimCall({
        organizationId: "org-b", leadId: "lead-1", destination: PHONE, units: 1,
        target: { kind: "lead", campaignId: "camp-1", attempt: 0 },
      }),
    ).rejects.toMatchObject({ code: "run_stopped" });
    expect(attempts()).toEqual([]);
  });

  describe("two leads with one number", () => {
    beforeEach(() => seedLead("lead-2"));
    const second = { ...DIAL, leadId: "lead-2" };

    it("gives one call, and skips the other lead", async () => {
      await app.post("/internal/call", DIAL);
      const res = await app.post("/internal/call", second);
      expect(res.body).toEqual({ error: "duplicate" });
      expect(lead("lead-2")).toMatchObject({ status: "SKIPPED_DUPLICATE", callAttempts: 0 });
      expect(h.post).toHaveBeenCalledTimes(1);
      expect(used()).toBe(1);
    });

    it.each([
      ["before it became due", 120_000, 200],
      ["after it became due", 30_000, 409],
    ])("contacted %s", async (_what, before, status) => {
      await app.post("/internal/call", DIAL);
      await db.contactAttempt.update({ where: { id: attempts()[0].id }, data: { claimedAt: new Date(Date.now() - before) } });
      await setLead({ status: "PENDING_FOLLOWUP", followUpAt: new Date(Date.now() - 60_000) }, "lead-2");
      expect((await app.post("/internal/call", second)).status).toBe(status);
    });

    it.each([
      ["since the retry was ordered", 23, 409],
      ["before the retry was ordered", 25, 200],
    ])("a due retry, the other lead contacted %s", async (_what, hoursAgo, status) => {
      await app.post("/internal/call", DIAL);
      await db.contactAttempt.update({ where: { id: attempts()[0].id }, data: { claimedAt: new Date(Date.now() - hoursAgo * 3_600_000) } });
      await setLead({ status: "PENDING_RETRY", nextCallAt: new Date(Date.now() - 1000) }, "lead-2");
      expect((await app.post("/internal/call", second)).status).toBe(status);
    });

    it.each([
      ["a first call", null, 409],
      ["a follow-up due since the other call", 60_000, 200],
    ])("postponed, %s", async (_what, followUpIn, status) => {
      await app.post("/internal/call", DIAL);
      const claimedAt = attempts()[0].claimedAt as Date;
      const followUpAt = followUpIn === null ? null : new Date(claimedAt.getTime() + followUpIn);
      // Its own postponed time is after the other call; that must not excuse it.
      await new Promise((r) => setTimeout(r, 5));
      await setLead({ status: "PENDING_CALL_WINDOW", nextCallAt: new Date(Date.now() - 1), followUpAt }, "lead-2");
      expect((await app.post("/internal/call", second)).status).toBe(status);
    });

    it("a call that may have been made counts", async () => {
      h.post.mockRejectedValueOnce(new Error("socket hang up"));
      await app.post("/internal/call", DIAL);
      expect(attempts()[0].state).toBe("UNKNOWN");
      expect((await app.post("/internal/call", second)).body).toEqual({ error: "duplicate" });
      expect(h.post).toHaveBeenCalledTimes(1);
    });

    it("a call that never reached Vapi doesn't count", async () => {
      h.post.mockRejectedValueOnce(Object.assign(new Error("x"), { response: { status: 402 } }));
      await app.post("/internal/call", DIAL);
      expect((await app.post("/internal/call", second)).status).toBe(200);
    });
  });

  describe.each(["PAST_DUE", "SUSPENDED", "CANCELED"])("%s between the checks and the claim", (status) => {
    it("429 with blocked, and no request", async () => {
      db.after("orgVapiNumber", "findUnique", () =>
        void db.organization.update({ where: { id: ORG }, data: { status } }),
      );
      const res = await app.post("/internal/call", DIAL);
      expect(res.status).toBe(429);
      expect(res.body).toMatchObject({ error: "quota_exceeded", blocked: true });
      expect(h.post).not.toHaveBeenCalled();
      expect(used()).toBe(0);
    });
  });

  it("an unreadable Vapi key: no claim, no unit, and an answer of its own", async () => {
    h.keyFails = true;
    const res = await app.post("/internal/call", DIAL);
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("vendor_key_unavailable");
    expect(attempts()).toEqual([]);
    expect(used()).toBe(0);
    expect(lead()).toMatchObject({ status: "NEW", callAttempts: 0 });
  });

  it.each([
    ["an open breaker", () => h.breakers.forEach((b) => Object.assign(b, { state: "OPEN", nextAttempt: Date.now() + 60_000 }))],
    ["a shutdown that has given up", () => h.giveUp.controller.abort()],
  ])("%s: no claim and no unit", async (_what, arrange) => {
    arrange();
    const res = await app.post("/internal/call", DIAL);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "vendor_unavailable" });
    expect(h.post).not.toHaveBeenCalled();
    expect(attempts()).toEqual([]);
    expect(used()).toBe(0);
  });

  it("outside calling hours: 409 with the next time, nothing claimed, charged or asked", async () => {
    h.now = new Date("2027-01-15T15:00:00Z"); // 7:00 in California
    const res = await app.post("/internal/call", DIAL);
    expect(res).toMatchObject({ status: 409, body: { error: "outside_calling_hours", nextAt: "2027-01-15T16:00:00.000Z" } });
    expect(attempts()).toEqual([]);
    expect(used()).toBe(0);
    expect(h.post).not.toHaveBeenCalled();
    expect(h.reserve).not.toHaveBeenCalled();
    expect(lead()).toMatchObject({ status: "NEW", callAttempts: 0 });

    await setLead({ state: "NY" }); // 10:00 there, but the number is Californian
    expect((await app.post("/internal/call", DIAL)).status).toBe(409);
  });

  it("an opt-out is the answer, whatever the time", async () => {
    h.now = new Date("2027-01-15T15:00:00Z");
    await setLead({ doNotCall: true });
    expect((await app.post("/internal/call", DIAL)).status).toBe(451);
  });

  it("sandbox: claimed like any call, with no unit and no request, at any time", async () => {
    h.now = new Date("2027-01-15T15:00:00Z");
    await db.organization.update({ where: { id: ORG }, data: { sandboxMode: true } });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      expect((await app.post("/internal/call", DIAL)).status).toBe(200);
      expect(attempts()[0]).toMatchObject({ units: 0, state: "ACCEPTED" });
      expect(lead().status).toBe("CALLED");
      expect(h.post).not.toHaveBeenCalled();
      expect(used()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([[{ attempt: -1 }], [{ attempt: "0" }], [{ runId: 5 }]])("refuses %j with 400", async (bad) => {
    expect((await app.post("/internal/call", { ...DIAL, ...bad })).status).toBe(400);
    expect(attempts()).toEqual([]);
  });
});

/** One row of the vendor table per case. */
describe("what Vapi answers", () => {
  const http4 = (status: number) => Object.assign(new Error("vendor"), { response: { status } });
  const net4 = (code: string, syscall?: string) =>
    Object.assign(new Error("net"), { code, cause: Object.assign(new Error("net"), { code, syscall }) });

  const released = async (failure: unknown, status: number, leadStatus: string) => {
    h.post.mockRejectedValue(failure);
    const res = await app.post("/internal/call", DIAL);
    expect(res.status).toBe(status);
    expect(attempts()[0]).toMatchObject({ state: "RELEASED", units: 0 });
    expect(lead()).toMatchObject({ status: leadStatus, callAttempts: 0 });
    expect(used()).toBe(0);
    givenBack();
  };

  it.each([
    ["a refused connection", net4("ECONNREFUSED", "connect")],
    ["a DNS failure", net4("ENOTFOUND", "getaddrinfo")],
    ["a temporary DNS failure", net4("EAI_AGAIN", "getaddrinfo")],
    ["an unreachable host", net4("EHOSTUNREACH", "connect")],
    ["an unreachable network", net4("ENETUNREACH", "connect")],
    ["401", http4(401)],
    ["402", http4(402)],
    ["403", http4(403)],
  ])("%s: released, 503, the lead waits", async (_what, failure) => {
    await released(failure, 503, "NEW");
  });

  it.each([400, 404, 422])("%s: released, 422, the lead FAILED", async (status) => {
    await released(http4(status), 422, "FAILED");
  });

  it("a call it won't make doesn't stop the next customer's (CAL-307)", async () => {
    h.post.mockRejectedValue(http4(400));
    for (let i = 0; i < 6; i++) {
      seedLead(`bad-${i}`, { phone: `+1415555020${i}` });
      expect((await app.post("/internal/call", { ...DIAL, leadId: `bad-${i}` })).status).toBe(422);
    }
    h.post.mockResolvedValue({ data: { id: "vapi-call-2" } });
    expect((await app.post("/internal/call", DIAL)).status).toBe(200);
  });

  it("a refusal that can't be saved gives nothing back", async () => {
    h.post.mockRejectedValue(http4(400));
    const real = (prisma as any).$transaction.bind(prisma);
    let n = 0;
    vi.spyOn(prisma as any, "$transaction").mockImplementation((...a: unknown[]) => (++n > 1 ? Promise.reject(new Error("down")) : real(...a)));
    expect((await app.post("/internal/call", DIAL)).status).toBe(504);
    expect(h.release).not.toHaveBeenCalled();
  });

  const tooMany = Object.assign(new Error("vendor"), { response: { status: 400, data: { message: "Over Concurrency Limit." } } });
  it.each([["400 that names it", tooMany], ["429", http4(429)]])("too many calls at once (%s): the lead waits", async (_what, failure) => {
    await released(failure, 503, "NEW");
  });

  it("too many calls at once: nobody is asked, charged or reserved for a while, and the breaker stays closed", async () => {
    h.post.mockRejectedValue(tooMany);
    const clock = vi.spyOn(Date, "now");
    try {
      let now = Date.now();
      clock.mockImplementation(() => now);
      for (const [refusals, wait] of [[1, 30], [2, 60], [3, 120], [4, 240], [5, 300], [6, 300]]) {
        expect((await app.post("/internal/call", DIAL)).body).toEqual({ error: "vendor_busy" });
        expect(h.post).toHaveBeenCalledTimes(refusals);
        now += wait * 1000 - 1;
        expect((await app.post("/internal/call", DIAL)).body).toEqual({ error: "vendor_busy" });
        expect(h.post).toHaveBeenCalledTimes(refusals);
        expect(h.reserve).toHaveBeenCalledTimes(refusals);
        now += 1;
        expect(h.breakers.map((b) => (b as { failures: number }).failures)).toEqual(h.breakers.map(() => 0));
      }
      h.post.mockResolvedValue({ data: { id: "vapi-call-2" } });
      expect((await app.post("/internal/call", DIAL)).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });

  it("answers that arrive together count as one refusal, and a late success ends nothing", async () => {
    let refuse!: () => void;
    let accept!: () => void;
    const refused = new Promise<never>((_ok, fail) => (refuse = () => fail(tooMany)));
    const accepted = new Promise((ok) => (accept = () => ok({ data: { id: "vapi-call-3" } })));
    h.post.mockReturnValueOnce(refused).mockReturnValueOnce(refused).mockReturnValueOnce(accepted);
    const input = { phoneNumberId: "pn", maxDurationSeconds: 60, toNumber: PHONE, customerName: "Biz", firstMessage: "Hi", systemPrompt: "Be helpful." };
    const results = Promise.allSettled([createCall(input), createCall(input), createCall(input)]);
    await vi.waitFor(() => expect(h.post).toHaveBeenCalledTimes(3));
    refuse();
    await vi.waitFor(() => expect(busy.until).toBeGreaterThan(0));
    const { until } = busy;
    accept();
    expect((await results).map((r) => r.status)).toEqual(["rejected", "rejected", "fulfilled"]);
    expect(busy).toEqual({ until, refusals: 1 });
    expect(until - Date.now()).toBeLessThanOrEqual(30_000);
  });

  it("a released step is claimed again for one more request", async () => {
    await released(http4(402), 503, "NEW");
    h.post.mockResolvedValue({ data: { id: "vapi-call-2" } });
    expect((await app.post("/internal/call", DIAL)).status).toBe(200);
    expect(attempts()).toEqual([expect.objectContaining({ state: "ACCEPTED", units: 1 })]);
    expect(used()).toBe(1);
    expect(h.release).not.toHaveBeenCalled();
  });

  const unknown = async () => {
    const res = await app.post("/internal/call", DIAL);
    expect(res.status).toBe(504);
    expect(res.body).toEqual({ error: "result_unknown" });
    expect(attempts()[0]).toMatchObject({ state: "UNKNOWN", units: 1 });
    expect(lead()).toMatchObject({ status: "CALL_UNKNOWN", callAttempts: 1 });
    expect(used()).toBe(1);
    expect(h.release).not.toHaveBeenCalled();
    expect((await app.post("/internal/call", DIAL)).body).toEqual({ error: "already_handled", state: "UNKNOWN" });
    expect(h.post).toHaveBeenCalledTimes(1);
  };

  it.each([
    ["500", http4(500)],
    ["502", http4(502)],
    ["408", http4(408)],
    ["a redirect", http4(307)],
    ["a timeout", net4("ECONNABORTED")],
    ["a reset", net4("ECONNRESET", "read")],
    ["a connect timeout", net4("ETIMEDOUT", "connect")],
    ["unreachable on an open connection", net4("EHOSTUNREACH", "read")],
    ["a cut request", net4("ERR_CANCELED")],
    ["something that is not a network error", new TypeError("boom")],
  ])("%s: unknown, 504", async (_what, failure) => {
    h.post.mockRejectedValue(failure);
    await unknown();
  });

  it.each([{}, { id: "" }, { id: 7 }, undefined])("2xx with %j: unknown, 504", async (data) => {
    h.post.mockResolvedValue({ data });
    await unknown();
  });

  describe("errors as real axios raises them", () => {
    async function through(port: number) {
      const { default: axios } = await vi.importActual<typeof import("axios")>("axios");
      h.post.mockImplementation((_url: string, body: unknown, config: object) =>
        axios.post(`http://127.0.0.1:${port}/call`, body, { ...config, proxy: false }),
      );
      return app.post("/internal/call", DIAL);
    }
    const listen = async (server: net.Server) => {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      return (server.address() as AddressInfo).port;
    };

    it("nothing listening: released", async () => {
      const server = net.createServer();
      const port = await listen(server);
      await new Promise<void>((r) => server.close(() => r()));
      expect((await through(port)).status).toBe(503);
      expect(attempts()[0].state).toBe("RELEASED");
    });

    it("the connection cut after the request: unknown", async () => {
      const server = net.createServer((socket) => socket.once("data", () => socket.destroy()));
      expect((await through(await listen(server))).status).toBe(504);
      expect(attempts()[0].state).toBe("UNKNOWN");
      server.close();
    });

    it("no answer until the shutdown gives up: unknown", async () => {
      const server = http.createServer(() => h.giveUp.controller.abort());
      expect((await through(await listen(server))).status).toBe(504);
      expect(attempts()[0].state).toBe("UNKNOWN");
      server.closeAllConnections();
      server.close();
    });
  });
});

describe("a re-arm while the call is in flight", () => {
  const claimIt = () =>
    claimCall({
      organizationId: ORG, leadId: "lead-1", destination: PHONE, units: 1,
      target: { kind: "lead", campaignId: "camp-1", attempt: 0, runId: "run-1" },
    });

  it.each([
    ["accepted", async (c: Awaited<ReturnType<typeof claimIt>>) => void (await settleAccepted(c, "v1"))],
    ["released", async (c: Awaited<ReturnType<typeof claimIt>>) => settleReleased(c, false)],
    ["rejected", async (c: Awaited<ReturnType<typeof claimIt>>) => settleReleased(c, true)],
  ])("stays when the call is %s", async (_what, settle) => {
    const claim = await claimIt();
    await setLead({ status: "PENDING_FOLLOWUP" });
    await settle(claim);
    expect(lead().status).toBe("PENDING_FOLLOWUP");
  });
});

describe("POST /internal/outreach-call", () => {
  it("the trial cap is counted again inside the claim, and answers 429", async () => {
    await db.organization.update({ where: { id: ORG }, data: { status: "TRIAL" } });
    // Last year's calls count too.
    db.seed("usageRecord", { id: "old", organizationId: ORG, periodStart: new Date(2025, 0, 1), callsMade: 24, leadsScraped: 0 });
    db.after("orgVapiNumber", "findUnique", () => db.seed("usageRecord", { id: "older", organizationId: ORG, periodStart: new Date(2024, 0, 1), callsMade: 1, leadsScraped: 0 }));

    expect(await app.post("/internal/outreach-call", body("r1"))).toMatchObject({ status: 429, body: { error: "trial_call_cap_exceeded" } });
    expect(h.post).not.toHaveBeenCalled();
  });

  const body = (recipientId: string, step = 0) => ({
    organizationId: ORG,
    phone: PHONE,
    source: { kind: "outreach", recipientId, sequenceId: "seq-1", step },
  });

  it("claims the step by number, and leaves the lead as it is", async () => {
    const res = await app.post("/internal/outreach-call", body("r1"));
    expect(res.status).toBe(200);
    expect(attempts()).toEqual([
      expect.objectContaining({
        stepKey: `outreach:seq-1:0:${PHONE}`, campaignId: null, recipientId: "r1", state: "ACCEPTED",
      }),
    ]);
    expect(lead()).toMatchObject({ status: "NEW", callAttempts: 0 });
    expect(db.rows("callLog")[0].summary).toContain("__outreach_recipient__:r1");
  });

  it("without a company name: 409, nothing claimed (CAL-294)", async () => {
    await db.organization.update({ where: { id: ORG }, data: { aiCallerCompany: "" } });
    expect(await app.post("/internal/outreach-call", body("r1"))).toMatchObject({ status: 409, body: { error: "ai_caller_not_set_up" } });
    expect(attempts()).toEqual([]);
    expect(h.post).not.toHaveBeenCalled();
  });

  it("outside calling hours: 409 with the next time, nothing claimed", async () => {
    h.now = new Date("2027-01-16T05:00:00Z"); // 21:00 in California
    const res = await app.post("/internal/outreach-call", body("r1"));
    expect(res).toMatchObject({ status: 409, body: { error: "outside_calling_hours", nextAt: "2027-01-16T16:00:00.000Z" } });
    expect(attempts()).toEqual([]);
    expect(h.post).not.toHaveBeenCalled();
  });

  it("calls one number once per step, whichever recipient asks", async () => {
    await app.post("/internal/outreach-call", body("r1"));
    const again = await app.post("/internal/outreach-call", body("r2"));
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "already_handled", state: "ACCEPTED" });
    expect((await app.post("/internal/outreach-call", body("r1", 1))).status).toBe(200);
    expect(h.post).toHaveBeenCalledTimes(2);
    expect(used()).toBe(2);
  });

  it.each([
    [undefined],
    [{ kind: "outreach", recipientId: "r1" }],
    [{ sequenceId: "seq-1" }],
  ])("refuses source %j with 400: no step, no claim", async (source) => {
    const res = await app.post("/internal/outreach-call", { organizationId: ORG, phone: PHONE, source });
    expect(res.status).toBe(400);
    expect(h.post).not.toHaveBeenCalled();
    expect(attempts()).toEqual([]);
  });
});

describe("webhook: a call whose answer was lost", () => {
  const unknownCall = async () => {
    h.post.mockRejectedValueOnce(Object.assign(new Error("t"), { code: "ECONNABORTED" }));
    await app.post("/internal/call", DIAL);
    return attempts()[0].id as string;
  };
  const ended = (name: unknown, id = "vapi-late") => ({
    type: "end-of-call-report",
    call: { id, name },
    endedReason: "voicemail",
    durationSeconds: 9,
  });

  it("accepts the attempt named by the call, and records the result", async () => {
    const id = await unknownCall();
    const res = await app.webhook(ended(id));
    expect(res.status).toBe(200);
    expect(attempts()[0]).toMatchObject({ state: "ACCEPTED", vendorId: "vapi-late" });
    expect(lead()).toMatchObject({ status: "CALLED", callAttempts: 1 });
    expect(db.rows("callLog")).toEqual([
      expect.objectContaining({ vapiCallId: "vapi-late", leadId: "lead-1", status: "VOICEMAIL", duration: 9 }),
    ]);
    expect(used()).toBe(1);
  });

  it.each(["transcript", 'transcript[transcriptType="final"]', "tool-calls", "status-update"])("matches on a %s event too", async (type) => {
    const id = await unknownCall();
    await app.webhook({ type, call: { id: "vapi-late", name: id }, toolCalls: [] });
    expect(attempts()[0].state).toBe("ACCEPTED");
    expect(db.rows("callLog")).toHaveLength(1);
  });

  it("dates the call log by the dial, not by the late report (CAL-225)", async () => {
    const id = await unknownCall();
    const dialled = new Date(Date.now() - 3_600_000);
    await (prisma as any).contactAttempt.updateMany({ where: { id }, data: { claimedAt: dialled } });
    await app.webhook(ended(id));
    expect(db.rows("callLog")[0].createdAt).toEqual(dialled);
  });

  it("leaves a re-armed lead re-armed", async () => {
    const id = await unknownCall();
    await setLead({ status: "PENDING_FOLLOWUP" });
    await app.webhook(ended(id));
    expect(lead().status).toBe("PENDING_FOLLOWUP");
    expect(attempts()[0].state).toBe("ACCEPTED");
  });

  it.each([["an unknown id", crypto.randomUUID()], ["a business name", "Acme Plumbing"], ["no name", undefined], ["a number", 5]])(
    "ignores %s",
    async (_what, name) => {
      await unknownCall();
      const res = await app.webhook(ended(name));
      expect(res.body).toEqual({ ok: true, unknown: true });
      expect(attempts()[0].state).toBe("UNKNOWN");
      expect(db.rows("callLog")).toEqual([]);
    },
  );

  it("does nothing without a valid signature", async () => {
    const id = await unknownCall();
    const res = await app.post("/api/vapi/webhook", { message: ended(id) }, { "x-vapi-signature": "0".repeat(64) });
    expect(res.status).toBe(401);
    expect(attempts()[0].state).toBe("UNKNOWN");
  });

  it("does not move an accepted attempt to another call", async () => {
    await app.post("/internal/call", DIAL);
    await app.webhook(ended(attempts()[0].id, "vapi-other"));
    expect(attempts()[0].vendorId).toBe("vapi-call-1");
    expect(db.rows("callLog")).toHaveLength(1);
  });
});
