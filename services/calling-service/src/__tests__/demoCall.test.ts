/**
 * CAL-208 — a demo call is claimed, answered at once and never calls twice.
 *
 * The real demo routes, webhook, claim code, opt-out checks and shared claims and
 * quota on a fake database that honours `startsWith` and `orderBy`. Vapi is faked
 * at axios. Every request has its own connection, so two can be in flight at once.
 */
import { inspect } from "node:util";
import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";

const h = vi.hoisted(() => {
  process.env.VAPI_WEBHOOK_SECRET = "demo-call-webhook-secret";
  process.env.NEXTAUTH_SECRET = "demo-call-auth-secret-0123456789abcdef";
  process.env.DNC_HASH_PEPPER = "test-pepper";
  return {
    post: vi.fn(),
    get: vi.fn(),
    reserve: vi.fn(async (..._a: unknown[]) => undefined),
    queue: vi.fn(async (..._a: unknown[]) => ({})),
    logs: [] as unknown[],
    now: new Date("2027-01-15T20:00:00Z"),
    breakers: [] as object[],
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const actual = (path: string) => vi.importActual<any>(`../../../../shared/src/${path}`);
  const { fakeOrgDb } = await vi.importActual<any>("../../../../tests/_helpers/fake-org-db");
  const log = (...args: unknown[]) => void h.logs.push(args);
  const logger: any = { info: log, warn: log, error: log, debug: log, child: () => logger };
  return {
    ...(await (await import("./helpers/realPhone")).realPhone()),
    ...(await actual("quota/index")),
    ...(await actual("quota/gemini")),
    ...(await actual("claims/index")),
    ...(await actual("errors")),
    checkTenantSession: (await actual("auth/index")).checkTenantSession,
    internalHeaders: (await actual("internal")).internalHeaders,
    reserveSpend: h.reserve,
    releaseSpend: async () => undefined,
    reserveGemini: async () => ({ next: async () => undefined, record: async () => undefined }),
    prisma: fakeOrgDb(),
    logger,
    reportError: (...args: unknown[]) => log("reportError", ...args),
    giveUp: new AbortController().signal,
    stopping: new AbortController().signal,
    trackWorker: () => undefined,
    watchWorker: () => undefined,
    setCircuitBreakerState: () => undefined,
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
    withSpan: (...a: unknown[]) => (a[a.length - 1] as () => unknown)(),
  };
});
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
vi.mock("../compliance/callingHours.js", async () => {
  const real = await vi.importActual<typeof import("../compliance/callingHours")>("../compliance/callingHours");
  return {
    ...real,
    assertCallingHours: (phone: string, state: string | null) => real.assertCallingHours(phone, state, h.now),
  };
});
vi.mock("axios", () => ({ default: { post: h.post, get: h.get, delete: vi.fn() } }));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "test-key" }));
vi.mock("../lib/queue.js", () => ({ callQueue: { add: h.queue }, redisConnection: {} }));
vi.mock("../lib/numberQueue.js", () => ({ numbersQueue: { add: vi.fn() } }));
vi.mock("../services/transcriptRag.js", () => ({ indexCallTranscript: vi.fn(async () => undefined) }));

import { prisma } from "@callora/shared";
import demoRouter, { lastAsked } from "../routes/demo.js";
import webhookRouter from "../routes/webhook.js";
import { busy } from "../services/vapiClient.js";
import { askAfter, readLostCalls } from "../workers/lostReports.js";

type Row = Record<string, any>;
interface FakeDb {
  writes: string[];
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  snapshot(): Record<string, Row[]>;
  failOnce(model: string, op: string, error?: Error): void;
  after(model: string, op: string, fn: () => void): void;
  onRaw(fn: (sql: string, values: unknown[]) => unknown): void;
  lead: { update(args: Row): Promise<unknown> };
  organization: { update(args: Row): Promise<unknown> };
  contactAttempt: { update(args: Row): Promise<unknown> };
  callLog: { update(args: Row): Promise<unknown> };
}
const db = prisma as unknown as FakeDb;

const PHONE = "+14155552671";
const OTHER_PHONE = "+14155552672";
const DIGITS = "4155552671";
const WORDS = "WORDS-spoken";

let url = "";
let server: http.Server;
beforeAll(async () => {
  const app = express();
  app.use("/api/vapi", webhookRouter); // raw body: before the JSON parser
  app.use(express.json());
  app.use("/api/demo", demoRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

function request(method: string, path: string, body?: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; text: string; body: any }>((resolve, reject) => {
    const req = http.request(
      `${url}${path}`,
      {
        method,
        agent: false,
        headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text, body: JSON.parse(text) }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const bearer = (org: string, role = "ADMIN") => ({
  authorization: `Bearer ${jwt.sign(
    { userId: `user-${org}-${role}`, organizationId: org, email: "a@example.test", role, tokenVersion: 0 },
    process.env.NEXTAUTH_SECRET as string,
  )}`,
});
const press = (org = "a", more: Row = {}, role = "ADMIN") =>
  request("POST", "/api/demo/call", JSON.stringify({ phone: PHONE, name: "Demo Co", ...more }), bearer(org, role));
const result = (id: string, org = "a") => request("GET", `/api/demo/call/${id}`, undefined, bearer(org));
const history = (org = "a") => request("GET", "/api/demo/history", undefined, bearer(org));

function webhook(message: unknown) {
  const body = JSON.stringify({ message });
  const signature = crypto.createHmac("sha256", process.env.VAPI_WEBHOOK_SECRET as string).update(body).digest("hex");
  return request("POST", "/api/vapi/webhook", body, { "x-vapi-signature": signature });
}
const report = (id = "vapi-call-1", more: Row = {}) =>
  webhook({ type: "end-of-call-report", call: { id }, durationSeconds: 41, transcript: `User: ${WORDS}`, ...more });

const attempts = (org?: string) => db.rows("contactAttempt").filter((a) => a.channel === "CALL" && (!org || a.organizationId === org));
const attempt = () => attempts()[0];
const logsOfCalls = () => db.rows("callLog");
const leads = () => db.rows("lead");
const used = (org = "a") => db.rows("usageRecord").filter((r) => r.organizationId === org).reduce((n, r) => n + r.callsMade, 0);
const dials = () => h.post.mock.calls.length;
const queuedJobs = () => h.queue.mock.calls.map((c) => (c[2] as Row).jobId);

/** The newest call as if made `ms` ago. */
async function age(ms: number, index = 0) {
  const at = new Date(Date.now() - ms);
  const a = attempts()[index];
  if (a) await db.contactAttempt.update({ where: { id: a.id }, data: { claimedAt: at } });
  if (a?.leadId) await db.lead.update({ where: { id: a.leadId }, data: { createdAt: at } });
  const log = logsOfCalls()[index];
  if (log) await db.callLog.update({ where: { id: log.id }, data: { createdAt: at } });
}
const MIN = 60_000;

const axiosError = (status?: number, message = "failed") =>
  Object.assign(new Error(message), { isAxiosError: true, ...(status && { response: { status } }) });
const vapiSays = (call: Row) => h.get.mockImplementation(async () => ({ data: call }));
const vapiEnded = (more: Row = {}) => vapiSays({ status: "ended", durationSeconds: 33, transcript: `User: ${WORDS}`, ...more });

/** Holds every dial until `release` or `fail`. */
function holdVapi() {
  const held: { resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
  h.post.mockImplementation(() => new Promise((resolve, reject) => void held.push({ resolve, reject })));
  return {
    held,
    release: () => held.splice(0).forEach((c) => c.resolve({ data: { id: "vapi-call-1" } })),
    fail: (err: unknown) => held.splice(0).forEach((c) => c.reject(err)),
  };
}
const until = async (what: () => boolean) => {
  for (let i = 0; i < 400; i++) {
    if (what()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("timed out");
};
/** Cuts the route's 8 s wait short. */
function shortWait() {
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
    real(fn, ms === 8_000 ? 30 : ms)) as typeof setTimeout);
}
/** Both requests have read the number's attempts before either may claim. */
function barrier(n: number) {
  let waiting = 0;
  let open: () => void = () => undefined;
  const all = new Promise<void>((r) => (open = r));
  h.reserve.mockImplementation(async () => {
    if (++waiting === n) open();
    await all;
    return undefined;
  });
}

beforeEach(() => {
  delete process.env.INTERNAL_SERVICE_TOKEN;
  h.logs.length = 0;
  h.now = new Date("2027-01-15T20:00:00Z"); // noon in California
  h.reserve.mockReset().mockImplementation(async () => undefined);
  h.queue.mockReset().mockImplementation(async () => ({}));
  let n = 0;
  h.post.mockReset().mockImplementation(async () => ({ data: { id: `vapi-call-${++n}` } }));
  h.get.mockReset().mockImplementation(async () => ({ data: { status: "in-progress" } }));
  Object.assign(busy, { until: 0, refusals: 0 });
  lastAsked.clear();
  askAfter.clear();
  for (const breaker of h.breakers) Object.assign(breaker, { state: "CLOSED", failures: 0, nextAttempt: 0 });
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void h.logs.push(args));
  }

  db.reset();
  db.onRaw(() => []);
  db.seed("plan", { id: "plan-1", monthlyCallQuota: 1000, maxCallsPerMonth: 1000 });
  for (const org of ["a", "b"]) {
    db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null, sandboxMode: false, aiCallerCompany: "Acme", aiSystemPrompt: "Be helpful." });
    db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: "plan-1" });
    db.seed("orgVapiNumber", { id: `n-${org}`, organizationId: org, status: "ACTIVE", vapiPhoneNumberId: `own-${org}` });
    for (const role of ["ADMIN", "MEMBER"]) {
      db.seed("user", { id: `user-${org}-${role}`, organizationId: org, role, tokenVersion: 0, emailVerified: true });
    }
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the claim: one call", () => {
  it("isn't made without a company name, and the page says what to do (CAL-294)", async () => {
    await db.organization.update({ where: { id: "a" }, data: { aiCallerCompany: "" } });
    expect(await press()).toMatchObject({ status: 409, body: { explanation: expect.stringContaining("company name under Settings") } });
    expect(h.post).not.toHaveBeenCalled();
    expect(used()).toBe(0);
  });

  it("is made before Vapi is asked, for this organisation, with no campaign and one unit", async () => {
    let atRequest: unknown;
    h.post.mockImplementation(async () => {
      atRequest = { state: attempt()?.state ?? "claimed", used: used() };
      return { data: { id: "vapi-call-1" } };
    });
    const res = await press();
    expect(res).toMatchObject({ status: 202, body: { id: expect.any(String) } });
    expect(res.body.alreadyRunning).toBeUndefined();
    expect(atRequest).toEqual({ state: "CLAIMED", used: 1 });
    expect(attempt()).toMatchObject({
      organizationId: "a", stepKey: `demo:a:${PHONE}:0`, destination: PHONE, leadId: res.body.id,
      units: 1, state: "ACCEPTED",
    });
    expect(attempt().campaignId ?? null).toBeNull();
    expect((h.post.mock.calls[0][1] as Row).name).toBe(attempt().id);
    expect(leads()).toEqual([expect.objectContaining({ id: res.body.id, organizationId: "a", status: "NEW" })]);
  });

  it.each(["MEMBER", "ADMIN"])("may be started by a %s", async (role) => {
    expect((await press("a", {}, role)).status).toBe(202);
    expect(dials()).toBe(1);
  });

  it("needs a signed-in user", async () => {
    const res = await request("POST", "/api/demo/call", JSON.stringify({ phone: PHONE, name: "x" }));
    expect(res.status).toBe(401);
    expect((await request("GET", "/api/demo/call/x")).status).toBe(401);
    expect(dials()).toBe(0);
  });

  it.each([
    ["different ids", [undefined, undefined]],
    ["the same id", ["3f6c2b1e-8a4d-4c2a-9f1b-2d7e5a6c9b01", "3f6c2b1e-8a4d-4c2a-9f1b-2d7e5a6c9b01"]],
  ])("two requests at the same moment, %s: one Vapi request, one unit, one id", async (what, ids) => {
    // With the same id the second is stopped at the lead, and never gets as far as the barrier.
    if (what === "different ids") barrier(2);
    const [a, b] = await Promise.all(ids.map((id) => press("a", { id })));
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(a.body.id).toBe(b.body.id);
    expect([a.body.alreadyRunning, b.body.alreadyRunning].filter(Boolean)).toHaveLength(what === "different ids" ? 1 : 0);
    expect(dials()).toBe(1);
    expect(attempts()).toHaveLength(1);
    expect(used()).toBe(1);
  });

  it("a request that read the attempts before the first claimed gets no second key", async () => {
    let letFirstClaim: () => void = () => undefined;
    let letSecondClaim: () => void = () => undefined;
    const gates = [new Promise<void>((r) => (letFirstClaim = r)), new Promise<void>((r) => (letSecondClaim = r))];
    let asked = 0;
    h.reserve.mockImplementation(async () => {
      await gates[asked++];
      return undefined;
    });
    const vapi = holdVapi();
    const first = press();
    await until(() => asked === 1);
    const second = press();
    // Both have read the attempts; only then does the first claim.
    await until(() => asked === 2);
    letFirstClaim();
    await until(() => vapi.held.length === 1);
    letSecondClaim();
    const loser = await second;
    vapi.release();
    const winner = await first;
    expect(loser.body).toEqual({ id: winner.body.id, alreadyRunning: true });
    expect(attempts()).toHaveLength(1);
    expect(dials()).toBe(1);
    expect(used()).toBe(1);
  });

  it.each(["(415) 555-2671", "415-555-2671", "+1 415 555 2671", PHONE])(
    "a press while the call is IN_PROGRESS, typed as %s, gives the first id and charges nothing",
    async (phone) => {
      const { id } = (await press()).body;
      const before = db.snapshot();
      const res = await press("a", { phone });
      expect(res).toMatchObject({ status: 202, body: { id, alreadyRunning: true } });
      expect(db.snapshot()).toEqual(before);
      expect(dials()).toBe(1);
    },
  );

  it("a press while the attempt is CLAIMED (Vapi not answered yet) gives the first id", async () => {
    shortWait();
    const vapi = holdVapi();
    const first = (await press()).body;
    expect(attempt().state).toBe("CLAIMED");
    const before = db.snapshot();
    expect((await press("a", { phone: "(415) 555-2671" })).body).toEqual({ id: first.id, alreadyRunning: true });
    expect(db.snapshot()).toEqual(before);
    expect(vapi.held).toHaveLength(1);
    vapi.release();
    await until(() => attempt().state === "ACCEPTED");
  });

  it("an unknown answer from Vapi: 202, the unit stays, and a press gives the first id", async () => {
    h.post.mockRejectedValueOnce(axiosError(500));
    const res = await press();
    expect(res.status).toBe(202);
    expect(attempt().state).toBe("UNKNOWN");
    expect(used()).toBe(1);
    expect((await press()).body).toEqual({ id: res.body.id, alreadyRunning: true });
    expect(dials()).toBe(1);
    expect(used()).toBe(1);
  });

  it("works again once the first call has ended", async () => {
    const first = (await press()).body;
    await report();
    const second = await press();
    expect(second.status).toBe(202);
    expect(second.body.id).not.toBe(first.id);
    expect(second.body.alreadyRunning).toBeUndefined();
    expect(attempts().map((a) => a.stepKey)).toEqual([`demo:a:${PHONE}:0`, `demo:a:${PHONE}:1`]);
    expect(dials()).toBe(2);
    expect(used()).toBe(2);
    // And the newest one is the one that counts.
    expect((await press()).body).toEqual({ id: second.body.id, alreadyRunning: true });
  });

  it("accepted and never heard of again: refused for 15 minutes, then works", async () => {
    const first = (await press()).body;
    await age(15 * MIN - 5_000);
    expect((await press()).body).toEqual({ id: first.id, alreadyRunning: true });
    await age(15 * MIN);
    vapiSays({ status: "ended" });
    const second = await press();
    expect(second.body.id).not.toBe(first.id);
    expect(dials()).toBe(2);
  });

  it.each(["UNKNOWN", "CLAIMED"])("uncertain (%s): no second call within 15 minutes, then only a press makes one (D-021)", async (state) => {
    h.post.mockRejectedValueOnce(axiosError());
    await press();
    await db.contactAttempt.update({ where: { id: attempt().id }, data: { state } });
    const first = attempt().leadId;
    await age(15 * MIN - 5_000);
    expect((await press("a", { phone: "(415) 555-2671" })).body).toEqual({ id: first, alreadyRunning: true });
    await age(15 * MIN);
    await readLostCalls();
    expect([dials(), used()]).toEqual([1, 1]);
    const [again, twice] = await Promise.all([press("a", { phone: "(415) 555-2671" }), press()]);
    expect([again.status, twice.status]).toEqual([202, 202]);
    expect(again.body.id === first || twice.body.id === first).toBe(false);
    expect([dials(), used()]).toEqual([2, 2]);
  });

  it("uncertain until Vapi's report names the attempt: then the number works again", async () => {
    h.post.mockRejectedValueOnce(axiosError(500));
    await press();
    await webhook({ type: "end-of-call-report", call: { id: "late-1", name: attempt().id }, transcript: "User: hi" });
    expect(attempt()).toMatchObject({ state: "ACCEPTED", vendorId: "late-1" });
    await age(20 * MIN);
    expect((await press()).status).toBe(202);
    expect(dials()).toBe(2);
  });

  it("another number is not held up", async () => {
    await press();
    const res = await press("a", { phone: OTHER_PHONE });
    expect(res.body.alreadyRunning).toBeUndefined();
    expect(dials()).toBe(2);
  });

  it("another organisation with the same number gets its own call, key and unit", async () => {
    const a = (await press("a")).body;
    const b = await press("b");
    expect(b.status).toBe(202);
    expect(b.body.alreadyRunning).toBeUndefined();
    expect(b.body.id).not.toBe(a.id);
    expect(attempts().map((r) => r.stepKey)).toEqual([`demo:a:${PHONE}:0`, `demo:b:${PHONE}:0`]);
    expect([used("a"), used("b")]).toEqual([1, 1]);
    expect(dials()).toBe(2);
  });

  it("another organisation's uncertain call doesn't refuse this one", async () => {
    h.post.mockRejectedValueOnce(axiosError(500));
    await press("a");
    await age(20 * MIN);
    expect((await press("b")).status).toBe(202);
  });

  it("another organisation sending the same id gets a 400 that says nothing, and no call", async () => {
    const id = "3f6c2b1e-8a4d-4c2a-9f1b-2d7e5a6c9b01";
    await press("a", { id });
    const res = await press("b", { id });
    expect(res).toMatchObject({ status: 400, body: { error: "Invalid 'id'" } });
    expect(res.text).not.toContain(id);
    expect(dials()).toBe(1);
    expect(used("b")).toBe(0);
    expect(leads()).toHaveLength(1);
  });
});

describe("refusals: nobody called, no unit, and each says why", () => {
  const nobody = async (status: number, explanation: RegExp, usedBefore = 0) => {
    const res = await press();
    expect(res.status).toBe(status);
    expect(res.body.explanation).toMatch(explanation);
    expect(res.body.explanation).not.toMatch(/415/);
    expect(used()).toBe(usedBefore);
    return res;
  };

  it.each([
    ["rejected", 400, 422],
    ["unavailable", 402, 503],
  ])("Vapi %s: released, and a retry works", async (_what, vapiStatus, status) => {
    h.post.mockRejectedValueOnce(axiosError(vapiStatus));
    await nobody(status, /Nobody was called/);
    expect(attempt()).toMatchObject({ state: "RELEASED", units: 0 });
    Object.assign(busy, { until: 0, refusals: 0 });
    const retry = await press();
    expect(retry.status).toBe(202);
    expect(retry.body.alreadyRunning).toBeUndefined();
    expect(attempts()).toEqual([expect.objectContaining({ state: "ACCEPTED", leadId: retry.body.id, stepKey: `demo:a:${PHONE}:0` })]);
    expect(used()).toBe(1);
  });

  it("opted out", async () => {
    db.seed("lead", { id: "old", organizationId: "a", phone: "(415) 555-2671", doNotCall: true, campaignId: "x" });
    db.onRaw((sql) => (sql.includes('"doNotCall"') ? db.rows("lead").filter((l) => l.doNotCall) : []));
    await nobody(409, /opted out/);
    expect(dials()).toBe(0);
    expect(attempts()).toEqual([]);
  });

  it("outside calling hours", async () => {
    h.now = new Date("2027-01-15T15:00:00Z");
    await nobody(409, /calling hours/);
    expect(dials()).toBe(0);
  });

  it("trial cap", async () => {
    await db.organization.update({ where: { id: "a" }, data: { status: "TRIAL" } });
    db.seed("usageRecord", { id: "old", organizationId: "a", periodStart: new Date(2025, 0, 1), callsMade: 25, leadsScraped: 0 });
    await nobody(409, /trial/, 25);
    expect(dials()).toBe(0);
  });

  it("quota used up", async () => {
    db.seed("plan", { id: "plan-0", monthlyCallQuota: 0, maxCallsPerMonth: 0 });
    db.seed("organization", { id: "c", status: "ACTIVE", gdprDeletedAt: null, sandboxMode: false, aiCallerCompany: "Acme", aiSystemPrompt: "Hi." });
    db.seed("subscription", { id: "sub-c", organizationId: "c", planId: "plan-0" });
    db.seed("orgVapiNumber", { id: "n-c", organizationId: "c", status: "ACTIVE", vapiPhoneNumberId: "own-c" });
    db.seed("user", { id: "user-c-ADMIN", organizationId: "c", role: "ADMIN", tokenVersion: 0, emailVerified: true });
    const res = await press("c");
    expect(res).toMatchObject({ status: 429, body: { explanation: expect.stringContaining("no calls or call minutes left") } });
    expect(used("c")).toBe(0);
    expect(dials()).toBe(0);
    expect(attempts()).toEqual([]);
  });

  it.each([
    ["spend cap reached", "SpendCapRefusedError", 429],
    ["spend cap unknown", "SpendCapCheckError", 503],
  ])("%s", async (_what, name, status) => {
    const shared = await vi.importActual<any>("../../../../shared/src/quota/gemini");
    h.reserve.mockRejectedValue(new shared[name]("x"));
    await nobody(status, /./);
    expect(dials()).toBe(0);
    expect(attempts()).toEqual([]);
  });

  it.each(["SUSPENDED", "CANCELED", "PAST_DUE"])("organisation %s", async (status) => {
    await db.organization.update({ where: { id: "a" }, data: { status } });
    await nobody(402, /blocked/);
    expect(dials()).toBe(0);
    expect(db.writes.filter((w) => !w.startsWith("organization"))).toEqual([]);
  });

  it("no number of its own yet", async () => {
    db.reset();
    db.onRaw(() => []);
    db.seed("organization", { id: "a", status: "ACTIVE", gdprDeletedAt: null, sandboxMode: false, aiCallerCompany: "Acme", aiSystemPrompt: "x" });
    db.seed("subscription", { id: "s", organizationId: "a", planId: "p" });
    db.seed("user", { id: "user-a-ADMIN", organizationId: "a", role: "ADMIN", tokenVersion: 0, emailVerified: true });
    const res = await press();
    expect(res.status).toBe(409);
    expect(res.body.explanation).toMatch(/Nobody was called/);
    expect(dials()).toBe(0);
  });
});

describe("GET /demo/call/:id", () => {
  const start = async () => (await press()).body.id as string;

  it("unknown id, another organisation's id, and a lead that is no demo: 404", async () => {
    const id = await start();
    db.seed("campaign", { id: "camp-a", organizationId: "a", name: "Spring" });
    db.seed("lead", { id: "normal", organizationId: "a", campaignId: "camp-a", createdAt: new Date() });
    for (const [asked, org] of [["nope", "a"], [id, "b"], ["normal", "a"]]) {
      const res = await result(asked, org);
      expect(res).toMatchObject({ status: 404, body: { explanation: "We found no demo call for this request." } });
    }
    expect((await result(id, "a")).status).toBe(200);
  });

  it("another organisation's poll never reads Vapi or writes", async () => {
    const id = await start();
    await age(MIN);
    vapiEnded();
    const before = db.snapshot();
    await result(id, "b");
    expect(h.get).not.toHaveBeenCalled();
    expect(db.snapshot()).toEqual(before);
  });

  it("history holds only this organisation's demo calls", async () => {
    await press("a");
    await report();
    expect((await history("b")).body).toEqual([]);
    expect((await history("a")).body).toEqual([expect.objectContaining({ vapiCallId: "vapi-call-1" })]);
  });

  it("history finds calls of both __DEMO__ campaigns, and of no other", async () => {
    db.seed("campaign", { id: "d1", organizationId: "a", name: "__DEMO__" }, { id: "d2", organizationId: "a", name: "__DEMO__" }, { id: "s", organizationId: "a", name: "Spring" });
    for (const c of ["d1", "d2", "s"]) {
      db.seed("lead", { id: `lead-${c}`, organizationId: "a", campaignId: c });
      db.seed("callLog", { id: `log-${c}`, leadId: `lead-${c}`, createdAt: new Date() });
    }
    expect((await history("a")).body.map((l: Row) => l.id).sort()).toEqual(["log-d1", "log-d2"]);
  });

  it.each(["COMPLETED", "NO_ANSWER", "VOICEMAIL", "FAILED"])("a %s log: DONE with the result", async (status) => {
    const id = await start();
    await db.callLog.update({ where: { id: logsOfCalls()[0].id }, data: { status, duration: 12, cost: 0.5, transcript: "User: hi", summary: "sum" } });
    // What it cost us is for no customer (CAL-232).
    const [shown] = (await history("a")).body;
    expect(shown).toMatchObject({ duration: 12, transcript: "User: hi", lead: { phone: expect.any(String) } });
    expect(Object.keys(shown).join()).not.toMatch(/cost|token/i);
    const res = await result(id);
    expect(res.body).toEqual({
      state: "DONE",
      analyzing: status === "COMPLETED",
      result: {
        status, durationSeconds: 12, transcript: "User: hi",
        analysis: { sentiment: "NEUTRAL", interestScore: 0, summary: "sum", nextSteps: "Try calling again.", isQualified: false },
      },
    });
  });

  it.each([
    [undefined, true],
    ["CLAIMED", true],
    ["RELEASED", true],
    ["UNKNOWN", false],
    ["ACCEPTED", false],
  ])("the qualification's claim %s: analyzing %s", async (state, analyzing) => {
    const id = await start();
    await report();
    const logId = logsOfCalls()[0].id;
    await db.lead.update({ where: { id }, data: { interestScore: 8 } });
    if (state) db.seed("contactAttempt", { id: "q", stepKey: `after-call:${logId}`, organizationId: "a", leadId: id, channel: "EMAIL", state, claimedAt: new Date(Date.now() + 1000) });
    const { body } = await result(id);
    expect(body).toMatchObject({ state: "DONE", analyzing });
    expect(body.result.analysis).toMatchObject(
      state === "ACCEPTED" ? { interestScore: 8, isQualified: true, nextSteps: "Follow up." } : { interestScore: 0, isQualified: false },
    );
  });

  it.each([undefined, "CLAIMED", "RELEASED"])("the qualification's claim %s: no longer analyzing 10 minutes after the call", async (state) => {
    const id = await start();
    await report();
    const { id: logId, duration } = logsOfCalls()[0] as { id: string; duration: number };
    if (state) db.seed("contactAttempt", { id: "q", stepKey: `after-call:${logId}`, organizationId: "a", leadId: id, channel: "EMAIL", state, claimedAt: new Date() });
    const endedAgo = async (ms: number) => {
      await db.callLog.update({ where: { id: logId }, data: { createdAt: new Date(Date.now() - duration * 1000 - ms) } });
      return (await result(id)).body;
    };
    expect(await endedAgo(10 * MIN - 5_000)).toMatchObject({ state: "DONE", analyzing: true });
    expect(await endedAgo(10 * MIN + 5_000)).toMatchObject({ state: "DONE", analyzing: false });
  });

  it.each([[6, false], [7, true]])("a score of %i: qualified %s", async (interestScore, isQualified) => {
    const id = await start();
    await report();
    await db.lead.update({ where: { id }, data: { interestScore } });
    db.seed("contactAttempt", { id: "q", stepKey: `after-call:${logsOfCalls()[0].id}`, organizationId: "a", leadId: id, channel: "EMAIL", state: "ACCEPTED" });
    expect((await result(id)).body.result.analysis).toMatchObject({ interestScore, isQualified });
  });

  it("completed without a transcript: nothing to analyse", async () => {
    const id = await start();
    await webhook({ type: "end-of-call-report", call: { id: "vapi-call-1" } });
    expect((await result(id)).body).toMatchObject({ state: "DONE", analyzing: false });
  });

  describe("a call that hasn't ended", () => {
    beforeEach(() => shortWait());

    it.each(["IN_PROGRESS log", "CLAIMED", "UNKNOWN"])("%s: IN_PROGRESS under 15 minutes, UNKNOWN after", async (what) => {
      const vapi = what === "CLAIMED" ? holdVapi() : undefined;
      if (what === "UNKNOWN") h.post.mockRejectedValueOnce(axiosError(500));
      const id = await start();
      await age(15 * MIN - 5_000);
      expect((await result(id)).body).toEqual(
        what === "UNKNOWN"
          ? { state: "IN_PROGRESS", explanation: "We haven't heard back yet whether the call started." }
          : { state: "IN_PROGRESS" },
      );
      await age(15 * MIN);
      expect((await result(id)).body).toEqual({ state: "UNKNOWN", explanation: "We couldn't find out how this call ended." });
      vapi?.release();
      if (vapi) await until(() => attempt().state === "ACCEPTED");
    });
  });

  const demoLeadAged = (ms: number) => {
    db.seed("campaign", { id: "d", organizationId: "a", name: "__DEMO__" });
    db.seed("lead", { id: "unclaimed", organizationId: "a", campaignId: "d", createdAt: new Date(Date.now() - ms) });
  };

  it.each([
    [55_000, { state: "IN_PROGRESS" }],
    [60_000, { state: "NOT_CALLED", explanation: "Nobody was called." }],
  ])("no attempt, lead %i ms old", async (ms, expected) => {
    demoLeadAged(ms);
    // The qualification's claim on the same lead is not the call's.
    db.seed("contactAttempt", { id: "q", stepKey: "after-call:zz", organizationId: "a", leadId: "unclaimed", channel: "EMAIL", state: "CLAIMED", claimedAt: new Date() });
    expect((await result("unclaimed")).body).toEqual(expected);
  });

  it("a released attempt: NOT_CALLED at once", async () => {
    h.post.mockRejectedValueOnce(axiosError(400));
    await press();
    expect((await result(leads()[0].id)).body).toEqual({ state: "NOT_CALLED", explanation: "Nobody was called." });
  });
});

describe("a closed organisation", () => {
  const mark = () => void db.organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } });

  it("marked between the read and the answer: 402 without words", async () => {
    const { id } = (await press()).body;
    await report();
    db.after("callLog", "findFirst", mark);
    const res = await result(id);
    expect(res).toMatchObject({ status: 402, body: { explanation: "Organization access blocked." } });
    expect(res.text).not.toContain(WORDS);
  });

  it("marked while the history is read: 402 without words", async () => {
    await press();
    await report();
    db.after("callLog", "findMany", mark);
    const res = await history();
    expect(res.status).toBe(402);
    expect(res.text).not.toContain(WORDS);
  });

  it("marked while Vapi is read: no words are written, no job", async () => {
    const { id } = (await press()).body;
    await age(MIN);
    h.get.mockImplementation(async () => {
      mark();
      return { data: { status: "ended", transcript: `User: ${WORDS}`, analysis: { summary: WORDS } } };
    });
    const res = await result(id);
    expect(res.status).toBe(402);
    expect(res.text).not.toContain(WORDS);
    expect(logsOfCalls()[0]).toMatchObject({ status: "COMPLETED" });
    expect(JSON.stringify(logsOfCalls())).not.toContain(WORDS);
    expect(h.queue).not.toHaveBeenCalled();
  });

  it("marked during the fallback's write: redacted, no job", async () => {
    const { id } = (await press()).body;
    await age(MIN);
    vapiEnded({ analysis: { summary: WORDS } });
    db.after("callLog", "updateMany", mark);
    expect((await result(id)).status).toBe(402);
    expect(logsOfCalls()[0]).toMatchObject({ transcript: "[REDACTED]", summary: "[REDACTED]" });
    expect(h.queue).not.toHaveBeenCalled();
  });
});

describe("a lost webhook", () => {
  let id = "";
  beforeEach(async () => {
    id = (await press()).body.id;
    await age(MIN);
  });

  it("is read from Vapi: saved and queued once", async () => {
    vapiEnded({ cost: 0.25, analysis: { summary: "sum" } });
    const res = await result(id);
    expect(res.body).toMatchObject({ state: "DONE", analyzing: true, result: { status: "COMPLETED", durationSeconds: 33 } });
    expect(res.body.result).not.toHaveProperty("cost");
    expect(logsOfCalls()).toEqual([expect.objectContaining({ status: "COMPLETED", transcript: `User: ${WORDS}`, vapiCostCents: 26 })]);
    expect(h.queue.mock.calls).toEqual([["callCompleted", { vapiCallId: "vapi-call-1", callLogId: logsOfCalls()[0].id, leadId: id }, expect.objectContaining({ jobId: "callCompleted-vapi-call-1" })]]);
    await result(id);
    expect(h.get).toHaveBeenCalledOnce();
    expect(h.queue).toHaveBeenCalledOnce();
  });

  it.each([
    ["customer-did-not-answer", "NO_ANSWER"],
    ["voicemail", "VOICEMAIL"],
  ])("%s needs no transcript", async (endedReason, status) => {
    vapiSays({ status: "ended", endedReason });
    expect((await result(id)).body).toMatchObject({ state: "DONE", result: { status } });
    expect(h.queue).toHaveBeenCalledOnce();
  });

  it.each([
    ["not ended", { status: "in-progress" }],
    ["ended without a transcript", { status: "ended" }],
  ])("%s: stays in progress, nothing written or queued", async (_what, call) => {
    vapiSays(call);
    const before = db.snapshot();
    expect((await result(id)).body).toEqual({ state: "IN_PROGRESS" });
    expect(db.snapshot()).toEqual(before);
    expect(h.queue).not.toHaveBeenCalled();
  });

  it("Vapi can't be read: still in progress", async () => {
    h.get.mockRejectedValue(axiosError(500));
    expect(await result(id)).toMatchObject({ status: 200, body: { state: "IN_PROGRESS" } });
  });

  it("Vapi is asked once in 15 seconds, however many pages wait, and not about an old call", async () => {
    await Promise.all(Array.from({ length: 10 }, () => result(id)));
    expect(h.get).toHaveBeenCalledOnce();
    lastAsked.clear();
    await result(id);
    expect(h.get).toHaveBeenCalledTimes(2);
    lastAsked.clear();
    await age(24 * 60 * MIN);
    await result(id);
    expect(h.get).toHaveBeenCalledTimes(2);
  });

  it("failing reads don't stop anyone's calls", async () => {
    h.get.mockRejectedValue(axiosError(500));
    for (let i = 0; i < 8; i++) {
      lastAsked.clear();
      await result(id);
    }
    expect(h.get).toHaveBeenCalledTimes(5); // then the reads' own breaker is open
    expect((await press("b")).status).toBe(202);
    expect(dials()).toBe(2);
  });

  it("the organisation can't be checked after the save: undone, and done once at the next read", async () => {
    vapiEnded();
    db.after("callLog", "updateMany", () => db.failOnce("organization", "findUnique"));
    expect((await result(id)).body).toEqual({ state: "IN_PROGRESS" });
    expect(queuedJobs()).toEqual([]);
    lastAsked.clear();
    await result(id);
    expect(logsOfCalls()[0]).toMatchObject({ status: "COMPLETED" });
    expect(queuedJobs()).toEqual(["callCompleted-vapi-call-1"]);
  });

  it("an opt-out only in the summary is saved, though there is no transcript", async () => {
    vapiSays({ status: "ended", analysis: { summary: "The user asked to be removed from the list and not to be called again." } });
    expect((await result(id)).body).toEqual({ state: "IN_PROGRESS" });
    expect(db.row("lead", id)).toMatchObject({ doNotCall: true });
  });

  describe("15 minutes later the number is called again", () => {
    beforeEach(() => age(15 * MIN));

    it("an opt-out in the lost call is read first: nobody is called", async () => {
      db.onRaw((sql) => (sql.includes('"doNotCall"') ? db.rows("lead").filter((l) => l.doNotCall) : []));
      vapiSays({ status: "ended", durationSeconds: 9, transcript: "User: Stop calling me." });
      expect(await press()).toMatchObject({ status: 409, body: { explanation: expect.stringContaining("opted out") } });
      expect(dials()).toBe(1);
      expect(used()).toBe(1);
    });

    it("nothing said against it: called, and the lost result is saved", async () => {
      vapiEnded();
      expect((await press()).status).toBe(202);
      expect(dials()).toBe(2);
      expect(logsOfCalls()[0]).toMatchObject({ status: "COMPLETED" });
    });

    it.each([
      ["can't be read", 503, () => h.get.mockRejectedValue(axiosError(500))],
      ["is still running", 409, () => vapiSays({ status: "in-progress" })],
    ])("the lost call %s: refused, no lead, no charge", async (_what, status, vapi) => {
      vapi();
      const before = db.snapshot();
      const res = await press();
      expect(res).toMatchObject({ status, body: { explanation: expect.stringContaining("Nobody was called") } });
      expect(db.snapshot()).toEqual(before);
      expect(dials()).toBe(1);
    });

    it("still running after a day: refused as unknown", async () => {
      await age(25 * 60 * MIN);
      vapiSays({ status: "in-progress" });
      expect(await press()).toMatchObject({ status: 409, body: { error: "call_result_unknown" } });
      expect(dials()).toBe(1);
    });

    it("a slow read: refused after 5 seconds, no lead", async () => {
      h.get.mockImplementation(() => new Promise(() => undefined));
      const real = globalThis.setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
        real(fn, ms === 5_000 ? 30 : ms)) as typeof setTimeout);
      expect((await press()).status).toBe(503);
      expect(leads()).toHaveLength(1);
    });

    it("marked for deletion while Vapi is read: 402, no lead, no call", async () => {
      h.get.mockImplementation(async () => {
        void db.organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } });
        return { data: { status: "ended" } };
      });
      expect((await press()).status).toBe(402);
      expect(leads()).toHaveLength(1);
      expect(dials()).toBe(1);
    });

    it.each([404, 410])("Vapi no longer has the call (%i): called", async (status) => {
      h.get.mockRejectedValue(axiosError(status));
      expect((await press()).status).toBe(202);
      expect(dials()).toBe(2);
    });
  });

  it("isn't asked about a call under 30 seconds old", async () => {
    await age(25_000);
    await result(id);
    expect(h.get).not.toHaveBeenCalled();
  });

  it("the webhook saves while Vapi is read: the GET changes nothing and queues nothing", async () => {
    h.get.mockImplementation(async () => {
      await report("vapi-call-1", { transcript: "User: from the webhook", durationSeconds: 77 });
      return { data: { status: "ended", endedReason: "voicemail", durationSeconds: 1 } };
    });
    const res = await result(id);
    expect(res.body).toMatchObject({ state: "DONE", result: { status: "COMPLETED", transcript: "User: from the webhook", durationSeconds: 77 } });
    expect(queuedJobs()).toEqual(["callCompleted-vapi-call-1"]);
  });

  it("the GET saves first, then the webhook: the same job id, so one job", async () => {
    vapiEnded();
    await result(id);
    await report();
    expect(new Set(queuedJobs())).toEqual(new Set(["callCompleted-vapi-call-1"]));
    expect(logsOfCalls()).toHaveLength(1);
  });

  it("two polls at once save and queue once", async () => {
    vapiEnded();
    const [a, b] = await Promise.all([result(id), result(id)]);
    // The one that didn't ask Vapi may answer first; it learns of the end next time.
    expect([a.body.state, b.body.state]).toContain("DONE");
    expect((await result(id)).body.state).toBe("DONE");
    expect(logsOfCalls()).toHaveLength(1);
    expect(queuedJobs()).toEqual(["callCompleted-vapi-call-1"]);
  });

  it.each([
    ["ended", `User: Stop calling me.`],
    ["voicemail", `User: Please remove me from your list.`],
  ])("a spoken opt-out (%s) is saved, and the number is not called again", async (endedReason, transcript) => {
    vapiSays({ status: "ended", endedReason, transcript });
    await result(id);
    expect(db.row("lead", id)).toMatchObject({ doNotCall: true, status: "DO_NOT_CALL" });
    db.onRaw((sql) => (sql.includes('"doNotCall"') ? db.rows("lead").filter((l) => l.doNotCall) : []));
    await age(20 * MIN);
    const res = await press();
    expect(res).toMatchObject({ status: 409, body: { explanation: expect.stringContaining("opted out") } });
    expect(dials()).toBe(1);
  });

  it("an opt-out that can't be saved leaves the call open, to be read again", async () => {
    vapiSays({ status: "ended", transcript: "User: Stop calling me." });
    db.failOnce("lead", "updateMany");
    expect((await result(id)).body.state).toBe("IN_PROGRESS");
    expect(logsOfCalls()[0].status).toBe("IN_PROGRESS");
    lastAsked.clear();
    expect((await result(id)).body.state).toBe("DONE");
    expect(db.row("lead", id)).toMatchObject({ doNotCall: true });
  });
});

describe("a lost webhook and the timer (CAL-210)", () => {
  let id = "";
  beforeEach(async () => {
    id = (await press()).body.id;
  });

  it.each([
    [15 * MIN - 5_000, "IN_PROGRESS", "IN_PROGRESS", []],
    [15 * MIN, "DONE", "COMPLETED", ["callCompleted-vapi-call-1"]],
  ])("ended without a transcript, %i ms old: %s", async (ms, state, status, jobs) => {
    await age(ms);
    vapiSays({ status: "ended" });
    // Past 15 minutes the page says UNKNOWN while the call is open; a saved result wins.
    expect((await result(id)).body.state).toBe(state);
    expect(logsOfCalls()[0]).toMatchObject({ status });
    expect(queuedJobs()).toEqual(jobs);
  });

  /** The page's read and the timer's, both waiting for Vapi; answered one at a time. */
  async function bothReading() {
    await age(20 * MIN);
    const held: (() => void)[] = [];
    h.get.mockImplementation(
      () => new Promise((resolve) => void held.push(() => resolve({ data: { status: "ended", durationSeconds: 33, transcript: `User: ${WORDS}` } }))),
    );
    const page = result(id);
    await until(() => held.length === 1);
    const timer = readLostCalls();
    await until(() => held.length === 2);
    return { page, timer, answerPage: held[0], answerTimer: held[1] };
  }

  it("page first: one result, one job", async () => {
    const both = await bothReading();
    both.answerPage();
    expect((await both.page).body).toMatchObject({ state: "DONE", result: { status: "COMPLETED" } });
    both.answerTimer();
    await both.timer;
    expect(logsOfCalls()).toEqual([expect.objectContaining({ status: "COMPLETED", transcript: `User: ${WORDS}` })]);
    expect(queuedJobs()).toEqual(["callCompleted-vapi-call-1"]);
  });

  it("timer first: one result, one job", async () => {
    const both = await bothReading();
    both.answerTimer();
    await both.timer;
    both.answerPage();
    expect((await both.page).body).toMatchObject({ state: "DONE" });
    expect(logsOfCalls()).toHaveLength(1);
    expect(queuedJobs()).toHaveLength(1);
  });

  it("an opt-out read by both at once is saved once", async () => {
    await age(20 * MIN);
    vapiSays({ status: "ended", transcript: "User: Stop calling me." });
    await Promise.all([result(id), readLostCalls()]);
    expect(db.row("lead", id)).toMatchObject({ doNotCall: true, status: "DO_NOT_CALL" });
    expect(db.rows("dncEntry").map((r) => r.phoneE164)).toEqual([PHONE]);
  });

  it("given up by the timer: UNKNOWN on the page and in the history, and the number may be called again", async () => {
    await age(25 * 60 * MIN);
    h.get.mockRejectedValue(axiosError(404));
    await readLostCalls();
    expect((await result(id)).body).toEqual({ state: "UNKNOWN", explanation: "We couldn't find out how this call ended." });
    expect((await history()).body).toEqual([expect.objectContaining({ status: "UNKNOWN", duration: 0 })]);
    expect((await press()).status).toBe(202);
    expect(dials()).toBe(2);

    await report();
    expect((await result(id)).body).toMatchObject({ state: "DONE", result: { status: "COMPLETED" } });
  });

  it("a 404 under a day after its start gives nothing up", async () => {
    await age(MIN * 20);
    h.get.mockRejectedValue(axiosError(404));
    await readLostCalls();
    expect(logsOfCalls()[0]).toMatchObject({ status: "IN_PROGRESS" });
  });

  it.each([
    ["just under", 24 * 60 * MIN - MIN, ["callCompleted-vapi-call-1"]],
    ["just over", 24 * 60 * MIN + MIN, []],
  ])("a press reads a call %s 24 hours old: saved, and the job only under", async (_what, ms, jobs) => {
    await age(ms);
    vapiEnded();
    expect((await press()).status).toBe(202);
    expect(logsOfCalls()[0]).toMatchObject({ status: "COMPLETED", transcript: `User: ${WORDS}` });
    expect(queuedJobs()).toEqual(jobs);
  });

  it("a report more than 24 hours late: shown on the page, not qualified", async () => {
    await age(24 * 60 * MIN + MIN);
    await report();
    expect((await result(id)).body).toMatchObject({ state: "DONE", result: { status: "COMPLETED" } });
    expect(queuedJobs()).toEqual([]);
  });
});

describe("sandbox", () => {
  beforeEach(async () => {
    await db.organization.update({ where: { id: "a" }, data: { sandboxMode: true } });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
  });

  it("asks neither Vapi nor the spend cap, charges nothing and queues nothing", async () => {
    const { id } = (await press()).body;
    await age(MIN);
    // Still open and old enough for the fallback.
    expect((await result(id)).body).toEqual({ state: "IN_PROGRESS" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await result(id)).body).toMatchObject({ state: "DONE", analyzing: false });
    expect([h.post, h.get, h.reserve, h.queue].map((f) => f.mock.calls.length)).toEqual([0, 0, 0, 0]);
    expect(used()).toBe(0);
    expect(db.row("lead", id)).toMatchObject({ status: "CALLED" });
  });

  it("a second press while it runs gives the same id; an opt-out stays", async () => {
    const { id } = (await press()).body;
    expect((await press()).body).toEqual({ id, alreadyRunning: true });
    await db.lead.update({ where: { id }, data: { status: "DO_NOT_CALL", doNotCall: true } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(db.row("lead", id)).toMatchObject({ status: "DO_NOT_CALL" });
  });
});

describe("Vapi is slow", () => {
  it("waits 8 seconds, answers with the id, and records a later success", async () => {
    const waits: unknown[] = [];
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      waits.push(ms);
      return real(fn, ms === 8_000 ? 30 : ms);
    }) as typeof setTimeout);
    const vapi = holdVapi();
    const res = await press();
    expect(waits).toContain(8_000);
    expect(res.status).toBe(202);
    vapi.release();
    await until(() => attempt().state === "ACCEPTED");
    expect(logsOfCalls()).toEqual([expect.objectContaining({ vapiCallId: "vapi-call-1", status: "IN_PROGRESS" })]);
  });

  it.each([
    ["unknown", 500, "UNKNOWN", 1],
    ["rejected", 400, "RELEASED", 0],
  ])("a later %s failure is recorded and handled", async (_what, status, state, units) => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    shortWait();
    const vapi = holdVapi();
    try {
      expect((await press()).status).toBe(202);
      vapi.fail(axiosError(status));
      await until(() => attempt().state === state);
      await new Promise((r) => setImmediate(r));
      expect(used()).toBe(units);
      expect(inspect(h.logs)).toContain("dial failed after the answer");
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("logs hold no claim key, phone number or transcript", () => {
  const quoting = () => Object.assign(new Error(`Invalid invocation demo:a:${PHONE}:0 ${PHONE} ${WORDS}`), { code: "P2000" });
  const clean = () => {
    expect(h.logs.length).toBeGreaterThan(0);
    const text = inspect(h.logs, { depth: 8, breakLength: Infinity });
    expect(text).not.toContain("demo:a:");
    expect(text).not.toContain(DIGITS);
    expect(text).not.toContain(WORDS);
  };

  it.each([
    ["contactAttempt", "findMany"],
    ["lead", "create"],
    ["contactAttempt", "createMany"],
    ["callLog", "upsert"],
  ])("a failing %s.%s", async (model, op) => {
    db.failOnce(model, op, quoting());
    const res = await press();
    expect(res.status).toBe(500);
    expect(res.text).not.toContain(DIGITS);
    clean();
  });

  it("a failing read of a result, and of the history", async () => {
    const { id } = (await press()).body;
    db.failOnce("callLog", "findFirst", quoting());
    expect((await result(id)).status).toBe(500);
    db.failOnce("callLog", "findMany", quoting());
    expect((await history()).status).toBe(500);
    clean();
  });

  /** As axios's: the request and the answer hang on the error, not in its message. */
  const quotingAnswer = () =>
    Object.assign(axiosError(500, "Request failed with status code 500"), {
      config: { data: JSON.stringify({ customer: { number: PHONE } }) },
      response: { status: 500, data: { message: `${PHONE} ${WORDS}` } },
    });

  it("an unknown answer from Vapi that quotes the number", async () => {
    h.post.mockRejectedValueOnce(quotingAnswer());
    await press();
    await press("a", { phone: "bad" });
    clean();
  });

  it("a late failure after the answer", async () => {
    shortWait();
    const vapi = holdVapi();
    await press();
    db.failOnce("callLog", "upsert", quoting());
    vapi.release();
    await until(() => h.logs.length > 0);
    clean();
  });

  it("a failing fallback, and a queue that is away", async () => {
    const { id } = (await press()).body;
    await age(MIN);
    h.get.mockRejectedValueOnce(quotingAnswer());
    await result(id);
    vapiEnded();
    db.failOnce("callLog", "updateMany", quoting());
    lastAsked.clear();
    await result(id);
    lastAsked.clear();
    h.queue.mockRejectedValueOnce(new Error("redis away"));
    expect((await result(id)).body.state).toBe("DONE");
    clean();
  });
});
