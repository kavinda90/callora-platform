/**
 * CAL-174 / CAL-133 — a lead search and `/enrich` ask Google and Gemini only
 * after the limits have passed, and record what they used. Real routes, shared
 * checks, Places service and scorer on a fake database; billing-service is a
 * stubbed `fetch`.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { prisma } from "@callora/shared";
import internalRouter from "../routes/internal.js";
import intelRouter from "../routes/leadIntel.js";
import * as enrichment from "../services/enrichment.js";

const TOKENS = 12;
const h = vi.hoisted(() => ({
  places: vi.fn(),
  gemini: vi.fn(),
  billing: vi.fn(),
  key: "dummy",
  lines: [] as unknown[],
}));

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../../../../shared/src/observability/logger", () => {
  const log = (...a: unknown[]) => void h.lines.push(a);
  return { logger: { info: log, warn: log, error: log, debug: log } };
});
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const gemini = await vi.importActual<any>("../../../../shared/src/quota/gemini");
  const log = (...a: unknown[]) => void h.lines.push(a);
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    ...quota,
    ...gemini,
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    logger: { info: log, warn: log, error: log, debug: log },
    getSecret: async () => "dummy",
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
  };
});
vi.mock("../config.js", () => ({ getServiceSecret: async () => h.key }));
vi.mock("axios", () => ({ default: { post: h.places } }));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: h.gemini };
    }
  },
}));
vi.mock("../services/bestTimePredictor.js", () => ({
  predictBestTime: async () => ({ hour: 10, dow: 2 }),
}));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { userId: "user-a", organizationId: "a", email: "a@a.test", role: "ADMIN" };
    next();
  },
}));

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  onRaw(fn: (sql: string) => unknown): void;
  failOnce(model: string, op: string, error?: Error): void;
}
const db = prisma as unknown as FakeDb;

const KEYWORD = "PRIVATE-QUERY";
const NAME = "PRIVATE-NAME";
const HEURISTIC = "heuristic";

const realFetch = globalThis.fetch;
let server: Server;
let base = "";

beforeAll(async () => {
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
    input.endsWith("/internal/spend-cap/check") ? h.billing(input, init) : realFetch(input, init),
  );
  for (const m of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, m).mockImplementation((...a) => void h.lines.push(a));
  }
  const app = express();
  app.use(express.json());
  app.use("/internal", internalRouter);
  app.use("/api/leads", intelRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const now = new Date();
const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);

interface Seed {
  placesLimit?: number | null;
  places?: number;
  tokenLimit?: number | null;
  aiTokens?: number;
  status?: string;
}

function seedOrg(org: string, s: Seed = {}) {
  db.seed("plan", {
    id: `plan-${org}`,
    monthlyLeadQuota: 1000,
    maxPlacesPerMonth: s.placesLimit ?? null,
    maxGeminiTokensPerMonth: s.tokenLimit ?? null,
  });
  db.seed("organization", { id: org, gdprDeletedAt: null, status: s.status ?? "ACTIVE" });
  db.seed("campaign", { id: `camp-${org}`, organizationId: org, name: "Spring" });
  db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
  db.seed("usageRecord", {
    id: `usage-${org}`,
    organizationId: org,
    periodStart: monthStart,
    periodEnd: monthEnd,
    leadsScraped: 0,
    placesScraped: s.places ?? 0,
    aiTokens: s.aiTokens ?? 0,
  });
}

const places = (count: number) => ({
  data: {
    places: Array.from({ length: count }, (_, i) => ({
      id: `p${i}`,
      displayName: { text: `${NAME} ${i}` },
      internationalPhoneNumber: `+1415555${String(1000 + i)}`,
    })),
  },
});

const answer = (text = '{"score":77,"reason":"fit"}') => ({
  response: { text: () => text, usageMetadata: { totalTokenCount: TOKENS } },
});

beforeEach(() => {
  db.reset();
  h.lines.length = 0;
  h.places.mockReset().mockResolvedValue(places(3));
  h.gemini.mockReset().mockResolvedValue(answer());
  h.billing.mockReset().mockImplementation(async () => new Response('{"ok":true}'));
});

async function post(path: string, body: Row = {}) {
  const res = await realFetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Row };
}
const scrape = (body: Row = {}) =>
  post("/internal/scrape", { organizationId: "a", campaignId: "camp-a", keyword: KEYWORD, location: "Austin", ...body });

const usage = (org = "a") => db.row("usageRecord", `usage-${org}`)!;
const reserved = () => h.billing.mock.calls.map(([, init]) => JSON.parse(init.body));
const scored = (count: number) =>
  vi.waitFor(() => expect(db.rows("lead").filter((l) => l.scoredAt)).toHaveLength(count));

function expectNothingPrivateLogged() {
  const logged = inspect(h.lines, { depth: 8 });
  for (const value of [KEYWORD, NAME, "+1415555"]) expect(logged).not.toContain(value);
}

async function expectNoSearch(status: number, error: string, body: Row = {}) {
  const res = await scrape(body);
  expect(res).toMatchObject({ status, body: { error } });
  expect(res.body).not.toHaveProperty("created");
  expect(h.places).not.toHaveBeenCalled();
  expect(h.gemini).not.toHaveBeenCalled();
  expect(db.rows("lead")).toEqual([]);
  expectNothingPrivateLogged();
  return res;
}

describe("a lead search", () => {
  it("asks Google for no more leads than a trial has left in its whole life (CAL-076)", async () => {
    seedOrg("a", { status: "TRIAL" });
    db.seed("usageRecord", { id: "old", organizationId: "a", periodStart: new Date(2025, 0, 1), callsMade: 0, leadsScraped: 45 });
    h.places.mockResolvedValue(places(20));
    expect((await scrape()).body.created).toBe(5);
    expect(JSON.stringify(h.places.mock.calls[0])).toContain('"pageSize":5');

    const res = await scrape();
    expect(res).toMatchObject({ status: 402, body: { error: "quota_exceeded", explanation: expect.stringContaining("50 leads are used up") } });
    expect(h.places).toHaveBeenCalledOnce();
  });

  it("a trial's leads used up by another search meanwhile, or not countable: nothing more is stored (CAL-076)", async () => {
    seedOrg("a", { status: "TRIAL" });
    h.places.mockImplementation(async () => {
      await (prisma as any).usageRecord.update({ where: { id: "usage-a" }, data: { leadsScraped: 48 } });
      return places(3);
    });
    expect((await scrape()).body.created).toBe(2);
    expect(usage().leadsScraped).toBe(50);

    db.reset();
    seedOrg("a", { status: "TRIAL" });
    h.places.mockResolvedValue(places(3));
    db.onRaw((sql) => {
      if (sql.includes('"UsageRecord"')) throw new Error("deadlock detected");
      return [];
    });
    expect(await scrape()).toMatchObject({ status: 200, body: { created: 0 } });
    expect(db.rows("lead")).toEqual([]);
  });

  it("reserves 5 cents before Google, then 1 cent once for 20 lead scores", async () => {
    seedOrg("a");
    h.places.mockResolvedValue(places(20));

    expect((await scrape()).body.created).toBe(20);
    await scored(20);

    expect(reserved()).toEqual([
      { orgId: "a", costCents: 5 },
      { orgId: "a", costCents: 1 },
    ]);
    expect(h.billing.mock.invocationCallOrder[0]).toBeLessThan(h.places.mock.invocationCallOrder[0]);
    expect(h.billing.mock.invocationCallOrder[1]).toBeLessThan(h.gemini.mock.invocationCallOrder[0]);
    expect(h.gemini).toHaveBeenCalledTimes(20);
    expect(usage()).toMatchObject({ placesScraped: 20, leadsScraped: 20, aiTokens: 20 * TOKENS });
    expect(db.rows("lead").every((l) => l.score === 77)).toBe(true);
  });

  it("the organisation is deleted while Google searches: no lead is stored (CAL-106)", async () => {
    seedOrg("a");
    h.places.mockImplementation(async () => {
      await (prisma as any).organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } });
      return places(3);
    });
    expect(await scrape()).toMatchObject({ status: 200, body: { created: 0 } });
    expect(db.rows("lead")).toEqual([]);
    expect(h.gemini).not.toHaveBeenCalled();
  });

  it("the organisation is deleted while its leads are scored: no score is stored (CAL-106)", async () => {
    seedOrg("a");
    h.places.mockResolvedValue(places(1));
    h.gemini.mockImplementation(async () => {
      await (prisma as any).organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } });
      return answer();
    });
    expect((await scrape()).body.created).toBe(1);
    await vi.waitFor(() => expect(h.gemini).toHaveBeenCalledOnce());
    await new Promise((r) => setTimeout(r, 50));
    expect(db.rows("lead").filter((l) => l.scoredAt || l.enrichmentJson)).toEqual([]);
  });

  it("Places limit used up: 429 with an explanation, Google isn't asked, nothing reserved", async () => {
    seedOrg("a", { placesLimit: 5, places: 5 });
    const res = await expectNoSearch(429, "quota_exceeded");
    expect(res.body).toMatchObject({ kind: "PLACES", current: 5, limit: 5 });
    expect(res.body.explanation).toContain("lead search");
    expect(h.billing).not.toHaveBeenCalled();
  });

  it("a search that finds nothing counts too: Google bills it (CAL-261)", async () => {
    seedOrg("a", { placesLimit: 20 });
    h.places.mockResolvedValue(places(0));
    expect(await scrape()).toMatchObject({ status: 200, body: { created: 0 } });
    expect(usage().placesScraped).toBe(20);
    expect((await scrape()).status).toBe(429);
    expect(h.places).toHaveBeenCalledTimes(1);
  });

  it("a search that passes the limit is recorded and answered; the next one is refused", async () => {
    seedOrg("a", { placesLimit: 5, places: 4 });

    expect(await scrape()).toMatchObject({ status: 200, body: { created: 3 } });
    expect(usage().placesScraped).toBe(24);
    await scored(3);

    expect((await scrape()).status).toBe(429);
    expect(h.places).toHaveBeenCalledTimes(1);
  });

  it("another organisation's used-up limit doesn't stop this one", async () => {
    seedOrg("b", { placesLimit: 1, places: 9 });
    seedOrg("a", { placesLimit: 5 });
    expect((await scrape()).status).toBe(200);
    await scored(3);
    expect(usage("b").placesScraped).toBe(9);
  });

  it("spend cap reached: 429, Google isn't asked", async () => {
    seedOrg("a");
    h.billing.mockResolvedValue(new Response("{}", { status: 402 }));
    await expectNoSearch(429, "spend_cap_exceeded");
  });

  it.each([
    ["answers 500", async () => new Response("{}", { status: 500 })],
    [
      "doesn't answer",
      async () => {
        throw new Error("fetch failed");
      },
    ],
  ])("billing %s: 503, Google isn't asked", async (_case, billing) => {
    seedOrg("a");
    h.billing.mockImplementation(billing);
    await expectNoSearch(503, "spend_cap_check_failed");
  });

  it("an overdue organisation: 402, Google isn't asked, nothing reserved", async () => {
    seedOrg("a", { status: "PAST_DUE" });
    await expectNoSearch(402, "quota_exceeded");
    expect(h.billing).not.toHaveBeenCalled();
  });

  it("a failed read of the limit: Google isn't asked, and the error's text isn't logged", async () => {
    seedOrg("a", { placesLimit: 100 });
    db.failOnce("usageRecord", "findFirst", new Error(`bad query ${KEYWORD}`));
    await expectNoSearch(500, "Scrape failed");
  });

  it("a failed count of the results keeps them", async () => {
    seedOrg("a");
    // The first update is the Places count.
    db.failOnce("usageRecord", "update", new Error(`bad write ${KEYWORD}`));
    expect(await scrape()).toMatchObject({ status: 200, body: { created: 3 } });
    await scored(3);
    expect(inspect(h.lines, { depth: 8 })).toContain("not recorded");
    expectNothingPrivateLogged();
  });

  it.each([
    ["spend cap reached", async () => new Response("{}", { status: 402 })],
    ["billing failing", async () => new Response("{}", { status: 500 })],
  ])("%s for the scores only: the leads are returned and scored without Gemini", async (_case, second) => {
    seedOrg("a");
    h.billing.mockImplementationOnce(async () => new Response("{}")).mockImplementation(second);

    expect(await scrape()).toMatchObject({ status: 200, body: { created: 3 } });
    await scored(3);

    expect(h.gemini).not.toHaveBeenCalled();
    expect(db.rows("lead").every((l) => l.scoreReason.includes(HEURISTIC))).toBe(true);
    expectNothingPrivateLogged();
  });

  it("token limit used up: the search goes on, Gemini isn't asked", async () => {
    seedOrg("a", { tokenLimit: 100, aiTokens: 100 });
    expect((await scrape()).status).toBe(200);
    await scored(3);
    expect(h.gemini).not.toHaveBeenCalled();
    expect(reserved()).toEqual([{ orgId: "a", costCents: 5 }]);
  });

  it.each(["unreadable", "blocked"])("a score answer that is %s: its tokens are recorded", async (kind) => {
    seedOrg("a");
    const bad = answer("not JSON");
    if (kind === "blocked") {
      bad.response.text = () => {
        throw new Error("blocked: SAFETY");
      };
    }
    h.gemini.mockResolvedValue(bad);

    await scrape();
    await scored(3);

    expect(usage().aiTokens).toBe(3 * TOKENS);
  });

  it("no lead added: nothing is reserved for scores", async () => {
    seedOrg("a");
    h.places.mockResolvedValue({ data: { places: [{ id: "p", displayName: { text: NAME } }] } });
    expect(await scrape()).toMatchObject({ status: 200, body: { created: 0, skipped: 1 } });
    expect(reserved()).toEqual([{ orgId: "a", costCents: 5 }]);
  });

  it.each([
    [2, 2],
    [2.9, 2],
    ["4", 4],
    [-1, 20],
    [0, 20],
    [1e9, 20],
    ["all", 20],
    [null, 20],
  ])("maxResults %j adds %i leads", async (maxResults, count) => {
    seedOrg("a");
    h.places.mockResolvedValue(places(25));
    expect((await scrape({ maxResults })).body.created).toBe(count);
    await scored(count);
  });

  it.each([{ organizationId: { not: "" } }, { keyword: ["x"] }, { campaignId: { not: "" } }, { campaignId: "" }, { campaignId: undefined }])(
    "not a usable string is 400, nothing asked: %o",
    async (body) => {
      seedOrg("a");
      expect((await scrape(body)).status).toBe(400);
      expect(h.billing).not.toHaveBeenCalled();
      expect(h.places).not.toHaveBeenCalled();
    },
  );
});

describe("a search that can't be made reserves nothing", () => {
  it("no key", async () => {
    seedOrg("a");
    h.key = "";
    const res = await scrape();
    h.key = "dummy";
    expect(res.status).toBe(500);
    expect(reserved()).toEqual([]);
    expect(h.places).not.toHaveBeenCalled();
  });

  it("the breaker is open after 5 failures: 503, and it closes again after 30 seconds", async () => {
    seedOrg("a");
    const now = vi.spyOn(Date, "now");
    try {
      const start = Date.now();
      now.mockReturnValue(start);
      h.places.mockRejectedValue(new Error("down"));
      for (let i = 0; i < 5; i++) await scrape();
      expect(reserved()).toHaveLength(5);

      expect((await scrape()).status).toBe(503);
      expect(reserved()).toHaveLength(5);
      expect(h.places).toHaveBeenCalledTimes(5);

      now.mockReturnValue(start + 30_001);
      h.places.mockResolvedValue({ data: { places: [] } });
      expect((await scrape()).status).toBe(200);
      expect(h.places).toHaveBeenCalledTimes(6);
    } finally {
      now.mockRestore();
    }
  });
});

it("a lead that can't be counted doesn't lose the others (CAL-194)", async () => {
  seedOrg("a");
  const quota = await import("@callora/shared");
  const real = quota.recordUsage;
  let failed = 0;
  const count = vi.spyOn(quota, "recordUsage").mockImplementation(async (org: any, kind: any, n: any) => {
    if (kind === "lead" && !failed++) throw new Error(NAME);
    return real(org, kind, n);
  });
  try {
    expect((await scrape()).status).toBe(200);
    expect(db.rows("lead")).toHaveLength(3);
    expect(failed).toBeGreaterThan(0);
    expect(usage().leadsScraped).toBe(2);
    await scored(3);
    expectNothingPrivateLogged();
  } finally {
    count.mockRestore();
  }
});

describe("POST /api/leads/:id/enrich", () => {
  it("another organisation's lead: 404, nothing asked or written", async () => {
    seedOrg("a");
    seedOrg("b");
    db.seed("lead", { id: "lead-b", organizationId: "b", businessName: NAME, notes: null, address: null });
    const before = db.row("lead", "lead-b");
    expect((await post("/api/leads/lead-b/enrich")).status).toBe(404);
    expect(h.gemini).not.toHaveBeenCalled();
    expect(reserved()).toEqual([]);
    expect(db.row("lead", "lead-b")).toEqual(before);
  });

  const seedLead = () =>
    db.seed("lead", { id: "lead-a", organizationId: "a", businessName: NAME, notes: null, address: null });

  it("three at a time for one organisation, and free again afterwards", async () => {
    seedOrg("a");
    seedLead();
    let finish!: () => void;
    const wait = new Promise<void>((r) => (finish = r));
    const lookup = vi.spyOn(enrichment, "enrichLead").mockImplementation(async () => {
      await wait;
      return { enrichedAt: "now" };
    });
    const enrich = () => realFetch(`${base}/api/leads/lead-a/enrich`, { method: "POST" });
    try {
      const first = [enrich(), enrich(), enrich()];
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(3));
      expect((await enrich()).status).toBe(429);
      finish();
      expect((await Promise.all(first)).map((r) => r.status)).toEqual([200, 200, 200]);
    } finally {
      lookup.mockRestore();
    }
    expect((await enrich()).status).toBe(200);
  });

  it("reserves 1 cent and records the tokens", async () => {
    seedOrg("a");
    seedLead();
    expect((await post("/api/leads/lead-a/enrich")).body.score).toEqual({ score: 77, reason: "fit" });
    expect(reserved()).toEqual([{ orgId: "a", costCents: 1 }]);
    expect(usage().aiTokens).toBe(TOKENS);
  });

  it.each([
    ["spend cap reached", 402],
    ["billing failing", 500],
  ])("%s: scored without Gemini", async (_case, status) => {
    seedOrg("a");
    seedLead();
    h.billing.mockResolvedValue(new Response("{}", { status }));

    const res = await post("/api/leads/lead-a/enrich");

    expect(res.status).toBe(200);
    expect(res.body.score.reason).toContain(HEURISTIC);
    expect(h.gemini).not.toHaveBeenCalled();
    expectNothingPrivateLogged();
  });
});
