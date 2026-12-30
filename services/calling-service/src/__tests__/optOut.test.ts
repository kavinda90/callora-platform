/**
 * CAL-097 — one check over the four opt-out lists, before the claim and again
 * inside it: the real routes, claim, quota and check on a fake database whose
 * transactions roll back.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import express, { type NextFunction, type Request, type Response } from "express";
import crypto from "node:crypto";

const h = vi.hoisted(() => ({
  post: vi.fn(),
  onKey: () => {},
  warned: [] as unknown[],
}));

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const claims = await vi.importActual<any>("../../../../shared/src/claims/index");
  const errors = await vi.importActual<any>("../../../../shared/src/errors");
  const { fakeOrgDb } = await vi.importActual<any>("../../../../tests/_helpers/fake-org-db");
  const logger = { info: () => {}, warn: (...a: unknown[]) => void h.warned.push(a), error: () => {}, debug: () => {}, child: () => logger };
  return {
    ...(await (await import("./helpers/realPhone")).realPhone()),
    ...quota,
    ...claims,
    ...errors,
    reserveSpend: async () => null,
    releaseSpend: async () => undefined,
    refusalAnswer: () => null,
    prisma: fakeOrgDb(),
    logger,
    giveUp: new AbortController().signal,
    watchWorker: () => undefined,
    setCircuitBreakerState: () => undefined,
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
    withSpan: (...a: unknown[]) => (a[a.length - 1] as () => unknown)(),
  };
});
vi.mock("axios", () => ({ default: { post: h.post, get: vi.fn(), delete: vi.fn() } }));
vi.mock("../config.js", () => ({
  getServiceSecret: async () => {
    h.onKey();
    return "test-key";
  },
}));
vi.mock("../lib/queue.js", () => ({ callQueue: { add: vi.fn() }, redisConnection: {} }));
vi.mock("../lib/numberQueue.js", () => ({ numbersQueue: { add: vi.fn() } }));
vi.mock("../middleware/requireAuth.js", async (original) => ({
  ...(await original<object>()),
  authenticate: (req: Request, _res: Response, next: NextFunction) => {
    (req as any).user = { id: "user-a", organizationId: "org-a", role: "ADMIN" };
    next();
  },
}));

import { prisma } from "@callora/shared";
import { serve } from "./helpers/closedOrg";
import internalRouter from "../routes/internal.js";
import demoRouter from "../routes/demo.js";
import complianceRouter from "../routes/compliance.js";
import { findOptOut } from "../compliance/optOut.js";

type Row = Record<string, any>;
const db = prisma as any;

const ORG = "org-a";
const OTHER = "org-b";
const PHONE = "+14155552671";
const TYPED = "(415) 555-2671";

/** The SQL of every raw lookup, and its values. */
const raw: { sql: string; values: unknown[] }[] = [];
let brokenRaw: string | null = null;
let onLock: () => void = () => {};

function answerRaw(sql: string, values: unknown[]): unknown {
  raw.push({ sql, values });
  if (sql.includes('FROM "Campaign"')) {
    onLock();
    return db.rows("campaign").filter((c: Row) => c.id === values[0] && c.organizationId === values[1]);
  }
  const [organizationId, digits] = values as [string, string];
  const hasDigits = (phone: string) => phone.normalize("NFKC").replace(/\D/g, "").includes(digits);
  const table = sql.includes('FROM "Lead"') ? "lead" : sql.includes('FROM "Blacklist"') ? "blacklist" : null;
  if (!table) return [];
  if (brokenRaw === table) throw new Error(`Invalid query for ${PHONE}`);
  return db
    .rows(table)
    .filter((r: Row) => r.organizationId === organizationId)
    .filter((r: Row) => (table === "lead" ? r.doNotCall : !r.deletedAt))
    .filter((r: Row) => hasDigits(String(r.phone ?? r.phoneNumber ?? "")));
}

/** A transaction that throws leaves nothing behind, as in Postgres. */
const rolledBack: unknown[] = [];
db.$transaction = async (fn: (tx: unknown) => unknown) => {
  const before: Record<string, Row[]> = db.snapshot();
  try {
    return await fn(db);
  } catch (err) {
    rolledBack.push(err);
    db.reset();
    db.onRaw(answerRaw);
    for (const [model, rows] of Object.entries(before)) db.seed(model, ...rows);
    throw err;
  }
};

const hash = (phone: string) => crypto.createHash("sha256").update(`test-pepper|${phone}`).digest("hex");

/** Each list, holding the number as some person typed it. */
const LISTS: [string, (org: string, typed?: string) => void, RegExp][] = [
  [
    "a marked lead",
    (org, typed = "1.415.555.2671 ext 5") =>
      db.seed("lead", { id: `marked-${org}`, organizationId: org, phone: typed, doNotCall: true, deletedAt: new Date() }),
    /^lead_do_not_call$/,
  ],
  [
    "the Blacklist",
    (org, typed = "001 415 555 2671") =>
      db.seed("blacklist", { id: `black-${org}`, organizationId: org, phoneNumber: typed, deletedAt: null }),
    /^blacklist$/,
  ],
  [
    "the organisation's do-not-call list",
    (org, typed = "0014155552671") =>
      db.seed("dNCEntry", { id: `own-${org}`, organizationId: org, phoneHash: hash(typed), source: "MANUAL" }),
    /^dnc_tenant:MANUAL$/,
  ],
  [
    "the platform list",
    (_org, typed = PHONE) => db.seed("dncEntry", { id: "p", phoneE164: typed, source: "ftc", expiresAt: null }),
    /^dnc_platform:ftc$/,
  ],
];
const BREAKS: [string, () => void, string][] = [
  ["marked leads", () => void (brokenRaw = "lead"), "lead"],
  ["the Blacklist", () => void (brokenRaw = "blacklist"), "blacklist"],
  ["the organisation's list", () => db.failOnce("dNCEntry", "findFirst"), "tenant_dnc"],
  ["the platform list", () => db.failOnce("dncEntry", "findMany"), "platform_dnc"],
];

let app: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
  app = await serve((a) => {
    a.use(express.json());
    a.use("/internal", internalRouter);
    a.use("/api/demo", demoRouter);
    a.use("/api/compliance", complianceRouter);
  });
});
afterAll(() => app.close());

beforeEach(() => {
  delete process.env.INTERNAL_SERVICE_TOKEN;
  process.env.DNC_HASH_PEPPER = "test-pepper";
  brokenRaw = null;
  onLock = () => {};
  h.onKey = () => {};
  h.post.mockReset().mockImplementation(async () => ({ data: { id: "vapi-call-1" } }));
  for (const level of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
  db.reset();
  db.onRaw(answerRaw);
  raw.length = 0;
  rolledBack.length = 0;
  db.seed("plan", { id: "plan-1", tier: "PRO", monthlyCallQuota: 1000, maxCallsPerMonth: 1000 });
  db.seed("organization", { id: ORG, status: "ACTIVE", gdprDeletedAt: null, sandboxMode: false, aiCallerCompany: "Acme", aiSystemPrompt: "Be helpful." });
  db.seed("subscription", { id: "sub-a", organizationId: ORG, planId: "plan-1" });
  db.seed("campaign", { id: "camp-1", organizationId: ORG, name: "Spring", status: "RUNNING", jobId: "run-1", retryDelayHours: 24 });
  db.seed("orgVapiNumber", { id: "n", organizationId: ORG, status: "ACTIVE", vapiPhoneNumberId: "own" });
  db.seed("lead", {
    id: "lead-1", organizationId: ORG, campaignId: "camp-1", businessName: "Biz", phone: TYPED,
    status: "NEW", callAttempts: 0, deletedAt: null, nextCallAt: null, followUpAt: null,
    consentGiven: true, doNotCall: false,
  });
});
afterEach(() => vi.restoreAllMocks());

const used = () => db.rows("usageRecord").reduce((n: number, r: Row) => n + r.callsMade, 0);
const lead = () => db.row("lead", "lead-1");
const call = () => app.post("/internal/call", { leadId: "lead-1", organizationId: ORG, aiCallerCompany: "Acme", aiSystemPrompt: "Be helpful." });
const outreach = (phone = TYPED) =>
  app.post("/internal/outreach-call", { organizationId: ORG, phone, source: { kind: "outreach", sequenceId: "s", step: 0 } });
const demo = (phone = TYPED) => app.post("/api/demo/call", { phone, name: "Biz" });

function expectNoCall() {
  expect(h.post).not.toHaveBeenCalled();
  expect(db.rows("contactAttempt")).toEqual([]);
  expect(used()).toBe(0);
}

describe("findOptOut", () => {
  it("control: finds nothing when no list has the number", async () => {
    await expect(findOptOut(db, PHONE, ORG)).resolves.toBeNull();
  });

  describe.each(LISTS)("%s", (_name, add, source) => {
    it("blocks the number however it was typed", async () => {
      add(ORG);
      await expect(findOptOut(db, PHONE, ORG)).resolves.toEqual({ source: expect.stringMatching(source) });
    });

    it("does not block another number", async () => {
      add(ORG);
      await expect(findOptOut(db, "+14155552672", ORG)).resolves.toBeNull();
    });
  });

  it.each(LISTS.slice(0, 3))("another organisation's entry doesn't block: %s", async (_name, add) => {
    add(OTHER);
    await expect(findOptOut(db, PHONE, ORG)).resolves.toBeNull();
    await expect(findOptOut(db, PHONE, OTHER)).resolves.not.toBeNull();
  });

  it("limits both text lookups to the organisation, and leaves deleted Blacklist rows out", async () => {
    await findOptOut(db, PHONE, ORG);
    expect(raw).toHaveLength(2);
    for (const { sql, values } of raw) {
      expect(sql).toContain('WHERE "organizationId" = ?');
      // Unlimited, one long entry could hold up every call.
      expect(sql).toMatch(/normalize\(left\("\w+", 256\), NFKC\)/);
      expect(values).toEqual([ORG, "4155552671", "104155552671", "14155552671"]);
    }
    expect(raw[0].sql).toContain('AND "doNotCall"');
    expect(raw[0].sql).not.toContain("deletedAt");
    expect(raw[1].sql).toContain('"deletedAt" IS NULL');
  });

  it("compares all digits when the national part is short", async () => {
    await findOptOut(db, "+298 123456", ORG);
    expect(raw.map((r) => r.values[1])).toEqual(["298123456", "298123456"]);
  });

  // As the code before CAL-097 wrote them.
  it.each([
    "+14155552671", "14155552671", "0014155552671", "+0014155552671", "01114155552671",
    "+104155552671", "+4155552671",
  ])("matches the old stored form %s on both do-not-call lists", async (stored) => {
    db.seed("dNCEntry", { id: "d", organizationId: ORG, phoneHash: hash(stored), source: "x" });
    await expect(findOptOut(db, PHONE, ORG)).resolves.toEqual({ source: "dnc_tenant:x" });
    db.reset();
    db.onRaw(answerRaw);
    db.seed("dncEntry", { id: "p", phoneE164: stored, source: "x", expiresAt: null });
    await expect(findOptOut(db, PHONE, ORG)).resolves.toEqual({ source: "dnc_platform:x" });
  });

  it.each([
    ["+141555526715", PHONE],
    ["+4420794609585", "+442079460958"],
    ["+44020794609585", "+442079460958"],
    ["+4402079460958", "+442079460958"],
  ])("matches a platform entry %s, with an extension or a zero stuck in it", async (stored, phone) => {
    db.seed("dncEntry", { id: "p", phoneE164: stored, source: "x", expiresAt: null });
    await expect(findOptOut(db, phone, ORG)).resolves.not.toBeNull();
  });

  it("honours a do-not-call entry that belongs to no organisation", async () => {
    db.seed("dNCEntry", { id: "d", organizationId: null, phoneHash: hash(PHONE), source: "x" });
    await expect(findOptOut(db, PHONE, ORG)).resolves.toEqual({ source: "dnc_tenant:x" });
  });

  it("honours a platform entry until it expires", async () => {
    db.seed("dncEntry", { id: "p", phoneE164: PHONE, source: "x", expiresAt: new Date(Date.now() + 60_000) });
    await expect(findOptOut(db, PHONE, ORG)).resolves.not.toBeNull();
    db.reset();
    db.onRaw(answerRaw);
    db.seed("dncEntry", { id: "p", phoneE164: PHONE, source: "x", expiresAt: new Date(Date.now() - 60_000) });
    await expect(findOptOut(db, PHONE, ORG)).resolves.toBeNull();
  });

  it.each(BREAKS)("counts as blocked when %s can't be read", async (_name, broken, list) => {
    broken();
    h.warned.length = 0;
    await expect(findOptOut(db, PHONE, ORG)).resolves.toEqual({ source: `compliance_check_failed:${list}` });
    // One line, without the number or the database's text, which can hold it.
    expect(h.warned).toHaveLength(1);
    expect(JSON.stringify(h.warned)).not.toMatch(/4155552671|Invalid|unavailable/);
  });

  it("counts as blocked without the pepper, without an organisation or for an unreadable number", async () => {
    delete process.env.DNC_HASH_PEPPER;
    await expect(findOptOut(db, PHONE, ORG)).resolves.toEqual({ source: "compliance_check_failed:tenant_dnc" });
    await expect(findOptOut(db, PHONE, "")).resolves.not.toBeNull();
    await expect(findOptOut(db, "020 7946 0958", ORG)).resolves.toEqual({ source: "unreadable_phone_number" });
  });
});

const PATHS: [string, () => ReturnType<typeof call>, number][] = [
  ["/internal/call", call, 451],
  ["/internal/outreach-call", () => outreach(), 451],
  ["/api/demo/call", () => demo(), 409],
];

describe.each(PATHS)("%s", (_path, request, status) => {
  it.each(LISTS)("is refused by %s", async (_name, add) => {
    add(ORG);
    expect((await request()).status).toBe(status);
    expectNoCall();
  });

  it.each(BREAKS)("makes no call when %s can't be read", async (_name, broken) => {
    broken();
    const res = await request();
    expect(res.status).toBe(_path === "/api/demo/call" ? 409 : 503);
    expectNoCall();
  });
});

describe("an opt-out saved while the call waits for its claim", () => {
  it.each(LISTS)("stops a campaign call, with nothing claimed or charged: %s", async (_name, add) => {
    onLock = () => add(ORG);
    const res = await call();
    expect(res).toMatchObject({ status: 451, body: { error: "dnc_blocked", leadId: "lead-1" } });
    expectNoCall();
    expect(lead()).toMatchObject({ status: "NEW", callAttempts: 0 });
    expect(rolledBack).toHaveLength(1);
  });

  it("is looked for after the claim and the charge", async () => {
    db.after("usageRecord", "updateMany", () => LISTS[3][1](ORG));
    expect((await call()).status).toBe(451);
    expectNoCall();
    expect(rolledBack).toHaveLength(1);
  });

  it("stops an outreach call", async () => {
    // The last read of the preflight.
    db.after("organization", "findUnique", () => db.after("dncEntry", "findMany", () => LISTS[3][1](ORG)));
    const res = await outreach();
    expect(res).toMatchObject({ status: 451, body: { error: "dnc_blocked" } });
    expectNoCall();
    expect(rolledBack).toHaveLength(1);
  });

  it.each(BREAKS)("a failed second read of %s rolls back and is not a database error", async (_name, broken) => {
    onLock = broken;
    const res = await call();
    expect(res).toMatchObject({ status: 503, body: { error: "compliance_check_failed" } });
    expectNoCall();
    expect(lead()).toMatchObject({ status: "NEW", callAttempts: 0 });
  });

  it.each(LISTS)("stops a demo call before the charge: %s", async (_name, add) => {
    h.onKey = () => add(ORG);
    expect((await demo()).status).toBe(409);
    expectNoCall();
  });
});

describe("a number we can't call", () => {
  const UNREADABLE = [
    "+1 415 555 2671 ext 5", "0014155552671", "+44 (0)20 7946 0958", "020 7946 0958", "415-555-2671 mobile",
  ];

  it.each(UNREADABLE)("is refused for a lead and an outreach call, not as an opt-out: %s", async (typed) => {
    await db.lead.update({ where: { id: "lead-1" }, data: { phone: typed } });
    for (const res of [await call(), await outreach(typed)]) {
      expect(res).toMatchObject({ status: 451, body: { error: "dnc_blocked", source: "unreadable_phone_number" } });
    }
    expectNoCall();
  });

  it("is reported as an opt-out if the number is on a list", async () => {
    await db.lead.update({ where: { id: "lead-1" }, data: { phone: "+1 415 555 2671 ext 5" } });
    db.seed("blacklist", { id: "b", organizationId: ORG, phoneNumber: PHONE });
    expect((await call()).body.source).toBe("blacklist");
    expectNoCall();
  });

  it("is reported as an opt-out if the lead has opted out", async () => {
    await db.lead.update({ where: { id: "lead-1" }, data: { phone: "020 7946 0958", doNotCall: true } });
    expect((await call()).body.source).toBe("lead_do_not_call");
  });

  it.each(UNREADABLE)("gets no demo, and nothing is created: %s", async (typed) => {
    const res = await demo(typed);
    expect(res.status).toBe(400);
    expect(res.body.explanation).toBe(res.body.error);
    expect(res.body.error).toMatch(/[a-z]{4}/);
    expect(db.rows("campaign")).toHaveLength(1);
    expect(db.rows("lead")).toHaveLength(1);
    expectNoCall();
  });
});

describe("the organisation's do-not-call list", () => {
  const entries = () => db.rows("dNCEntry").map((r: Row) => [r.organizationId, r.phoneHash]);

  it("refuses what it can't read, with the reason, and stores nothing", async () => {
    const res = await app.post("/api/compliance/dnc", { phone: "020 7946 0958" });
    expect(res).toMatchObject({ status: 400, body: { problem: "no_country_code" } });
    expect(res.body.error).toContain("country code");
    expect(res.body.explanation).toBe(res.body.error);
    expect(entries()).toEqual([]);
  });

  it.each(["+1 415 555 2671 ext 5", "0014155552671", "415-555-2671 (cell)", "tel:+14155552671", TYPED])(
    "stores %s in the form old code reads, and says how it was read",
    async (typed) => {
      const res = await app.post("/api/compliance/dnc", { phone: typed });
      expect(res).toMatchObject({ status: 201, body: { readAs: PHONE } });
      expect(entries()).toEqual([[ORG, hash(PHONE)]]);
    }
  );

  async function upload(csv: string) {
    const form = new FormData();
    form.append("file", new Blob([csv], { type: "text/csv" }), "list.csv");
    const body = new Response(form);
    const chunks = Buffer.from(await body.arrayBuffer());
    const layer = (complianceRouter as any).stack.find((l: any) => l.route?.path === "/dnc/import");
    const server = express();
    server.use("/dnc/import", (req, _res, next) => {
      (req as any).user = { id: "user-a", organizationId: ORG };
      next();
    });
    server.post("/dnc/import", ...layer.route.stack.map((s: any) => s.handle));
    const listening = server.listen(0, "127.0.0.1");
    await new Promise((r) => listening.once("listening", r));
    try {
      const res = await fetch(`http://127.0.0.1:${(listening.address() as any).port}/dnc/import`, {
        method: "POST",
        headers: { "content-type": body.headers.get("content-type")! },
        body: chunks,
      });
      return (await res.json()) as Row;
    } finally {
      listening.close();
    }
  }

  it("imports the good rows and names the refused ones, without their numbers", async () => {
    const out = await upload("phone\n4155552671 mobile\n020 7946 0958\n+1415555\n+442079460958\n");
    expect(out).toMatchObject({ imported: 2, skipped: 2, total: 4 });
    expect(out.refused).toEqual([
      { row: 2, reason: expect.stringContaining("country code") },
      { row: 3, reason: expect.stringContaining("digits") },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/4155552671|442079460958|1415555/);
    expect(entries()).toEqual([[ORG, hash(PHONE)], [ORG, hash("+442079460958")]]);
  });

  it("lists the first 100 refused rows only", async () => {
    const out = await upload(`phone\n${"nothing\n".repeat(150)}`);
    expect(out).toMatchObject({ imported: 0, skipped: 150 });
    expect(out.refused).toHaveLength(100);
  });
});
