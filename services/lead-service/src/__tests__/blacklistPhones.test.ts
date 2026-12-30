/**
 * CAL-097: the Blacklist page refuses what can't be read, finds an entry by
 * digits, limits the list, and lead search compares the same way. Real parser
 * and comparison on a fake database; the SQL itself is run against Postgres by
 * tests/integration/opt-outs.check.mjs.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { PHONE_PROBLEMS } from "@callora/shared";
import blacklistRouter, { MAX_ENTRIES } from "../routes/blacklist.js";
import internalRouter from "../routes/internal.js";

type Entry = { id: string; organizationId: string; phoneNumber: string; deletedAt: Date | null };

const h = vi.hoisted(() => {
  const state = {
    entries: [] as any[],
    leads: [] as any[],
    places: [] as { name: string; phone?: string }[],
    extra: 0,
    fail: false,
    createFail: false,
  };
  const digits = (text: string) => text.normalize("NFKC").replace(/[^0-9]+/g, "");
  const prisma = {
    campaign: { findFirst: async () => ({ id: "camp-a" }) },
    // The digit comparison of shared/src/blacklist.ts.
    $queryRaw: async (_sql: TemplateStringsArray, organizationId: string, wanted: string, zero: string, plain: string) => {
      if (state.fail) throw new Error("database down");
      return state.entries.filter(
        (e) => e.organizationId === organizationId && !e.deletedAt && digits(e.phoneNumber).split(zero).join(plain).includes(wanted)
      );
    },
    blacklist: {
      count: async ({ where }: any) =>
        state.extra + state.entries.filter((e) => e.organizationId === where.organizationId && !e.deletedAt).length,
      create: async ({ data }: any) => {
        if (state.createFail) throw new Error(`cannot write ${data.phoneNumber}`);
        const entry = { id: `e${state.entries.length}`, deletedAt: null, ...data };
        state.entries.push(entry);
        return entry;
      },
    },
    lead: {
      findMany: async ({ where }: any) =>
        state.leads.filter(
          (l) =>
            l.organizationId === where.organizationId &&
            where.OR.some(({ phone }: any) => (phone.endsWith ? l.phone?.endsWith(phone.endsWith) : l.phone === phone))
        ),
      create: async ({ data }: any) => {
        state.leads.push(data);
        return { id: `l${state.leads.length}` };
      },
    },
    leadIntentEvent: { findMany: async () => [] },
  };
  return { state, prisma };
});

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: h.prisma,
  assertWithinQuota: async () => ({ leadsLeft: null }),
  assertPlanLimitLeft: async () => undefined,
  reserveSpend: async () => undefined,
  recordUsage: async () => undefined,
  QuotaError: class extends Error {},
}));
vi.mock("../middleware/requireAuth.js", async (original) => ({
  ...(await original<object>()),
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: "org-a", role: "ADMIN" };
    next();
  },
}));
vi.mock("../services/places.js", () => ({
  PlacesService: class {
    assertAvailable = async () => undefined;
    async findLeads() {
      return h.state.places;
    }
  },
}));
vi.mock("../services/enrichment.js", () => ({ enrichLead: async () => ({}) }));
vi.mock("../services/leadScorer.js", () => ({ scoreLead: async () => ({ score: 1, reason: "" }) }));
vi.mock("../services/bestTimePredictor.js", () => ({ predictBestTime: async () => ({ hour: 1, dow: 1 }) }));
vi.mock("../services/gemini.js", () => ({ GeminiService: class {} }));

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use("/blacklist", blacklistRouter);
app.use("/internal", internalRouter);
const server = app.listen(0, "127.0.0.1");
const spies = (["warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
afterAll(() => {
  server.close();
  spies.forEach((s) => s.mockRestore());
});
beforeEach(() => {
  h.state.entries.length = 0;
  h.state.leads.length = 0;
  h.state.places = [];
  h.state.extra = 0;
  h.state.fail = false;
  h.state.createFail = false;
  spies.forEach((s) => s.mockClear());
});

async function post(path: string, body: unknown) {
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const add = (phoneNumber: unknown, reason?: unknown) => post("/blacklist", { phoneNumber, reason });
const entry = (phoneNumber: string, organizationId = "org-a", more: Partial<Entry> = {}) =>
  h.state.entries.push({ id: `seed${h.state.entries.length}`, organizationId, phoneNumber, deletedAt: null, ...more });
const texts = () => h.state.entries.map((e) => e.phoneNumber);

describe("POST /blacklist", () => {
  it.each([
    ["(415) 555-0101", "+14155550101"],
    ["415-555-0101 mobile", "+14155550101"],
    ["tel:+14155550101", "+14155550101"],
    ["+1 415 555 0101 ext 5", "+14155550101"],
    ["0014155550101", "+14155550101"],
    ["+44 (0)20 7946 0958", "+442079460958"],
  ])("%s: stored as typed, answered as read", async (typed, readAs) => {
    const res = await add(typed, "asked");
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ phoneNumber: typed, reason: "asked", organizationId: "org-a", readAs });
    expect(texts()).toEqual([typed]);
  });

  it("takes the organisation from the login, not from the request", async () => {
    entry("+14155550101", "org-b");
    const res = await post("/blacklist", { phoneNumber: "4155550101", organizationId: "org-b" });
    expect(res.status).toBe(201);
    expect(h.state.entries.at(-1)).toMatchObject({ organizationId: "org-a", phoneNumber: "4155550101" });
  });

  it("adds a number that only ends like another entry", async () => {
    entry("415-555-1234");
    expect((await add("+354 555 1234")).status).toBe(201);
    expect(texts()).toEqual(["415-555-1234", "+354 555 1234"]);
  });

  // The digits of the text as typed don't contain the number.
  it("adds the number itself where the typed text would not block it", async () => {
    expect((await add("415-555\u00b2-0101")).status).toBe(201);
    expect(texts()).toEqual(["415-555\u00b2-0101", "+14155550101"]);
  });

  it.each([
    ["x", "not_a_number"],
    ["020 7946 0958", "no_country_code"],
    ["+1415555", "wrong_length"],
    ["415-555-0101 / 415-555-0102", "no_country_code"],
    ["", "empty"],
  ] as const)("%j: refused with the reason, nothing stored", async (typed, problem) => {
    const res = await add(typed);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: PHONE_PROBLEMS[problem], explanation: PHONE_PROBLEMS[problem], problem });
    expect(texts()).toEqual([]);
  });

  it.each([
    ["65 characters", `4155550101${" ".repeat(55)}`],
    // 64 characters or fewer as typed, far more after NFKC.
    ["long as typed, short after NFKC", `4155550101 ${"e\u0301".repeat(30)}`],
    ["long after NFKC", `4155550101 ${"\ufdfa".repeat(4)}`],
    ["a long row of accents", `4155550101${"\u0301".repeat(280_000)}`],
    ["a number, not text", 4155550101],
    ["an object", { contains: "1" }],
  ])("refuses %s", async (_label, typed) => {
    const res = await add(typed);
    expect(res.status).toBe(400);
    expect(res.body.problem).toBe("not_a_number");
    expect(texts()).toEqual([]);
  });

  it("refuses a reason that isn't text", async () => {
    const res = await add("4155550101", { a: 1 });
    expect(res.status).toBe(400);
    expect(texts()).toEqual([]);
  });

  it("finds an entry written another way", async () => {
    entry("+1 (415) 555-0101 ext 9");
    const res = await add("4155550101");
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "Number already blacklisted", readAs: "+14155550101" });
    expect(texts()).toHaveLength(1);
  });

  it("another organisation's entry or a removed one doesn't count", async () => {
    entry("4155550101", "org-b");
    entry("4155550101", "org-a", { deletedAt: new Date() });
    expect((await add("4155550101")).status).toBe(201);
  });

  it("adds a text whose second reading isn't blocked yet", async () => {
    // Read as +44 207946 with an extension, and by its digits as the whole number.
    const typed = "+44 20 7946 x0958";
    entry("+44207946"); // blocks the first reading only
    expect((await add(typed)).status).toBe(201);
    expect(texts()).toContain(typed);
  });

  it("at the limit: says the number was not added; one already blocked is still reported so", async () => {
    entry("4155550199");
    h.state.extra = MAX_ENTRIES - 1;

    const full = await add("4155550101");
    expect(full.status).toBe(409);
    expect(full.body).toMatchObject({ code: "blacklist_full", limit: MAX_ENTRIES });
    expect(full.body.explanation).toContain("NOT added");
    expect(full.body.explanation).not.toContain("555");
    expect(texts()).toHaveLength(1);

    expect((await add("4155550199")).body.error).toBe("Number already blacklisted");

    h.state.extra = MAX_ENTRIES - 2;
    expect((await add("4155550101")).status).toBe(201);
  });

  it("counts only the caller's entries towards the limit", async () => {
    entry("4155550199", "org-b");
    h.state.extra = MAX_ENTRIES - 1;
    expect((await add("4155550101")).status).toBe(201);
  });

  it.each(["fail", "createFail"] as const)("a database error (%s): 500 without its text, no number logged", async (flag) => {
    h.state[flag] = true;
    const res = await add("4155550101");
    expect(res.status).toBe(500);
    expect(res.body.explanation).toBe("The number could not be saved. Please try again.");
    // inspect, not JSON: an Error's text doesn't survive JSON.stringify.
    expect(inspect([res.body, ...spies.map((s) => s.mock.calls)], { depth: 5 })).not.toContain("4155550101");
  });
});

describe("POST /internal/scrape", () => {
  const scrape = () => post("/internal/scrape", { organizationId: "org-a", campaignId: "camp-a", keyword: "k", location: "l" });
  const found = (...phones: (string | undefined)[]) =>
    (h.state.places = phones.map((phone, i) => ({ name: `p${i}`, phone })));

  it("skips a number blacklisted in another form, and only the caller's entries count", async () => {
    entry("(415) 555.0101");
    entry("4155550102", "org-b");
    found("+1 415-555-0101", "+1 415-555-0102");
    const res = await scrape();
    expect(res.body).toMatchObject({ created: 1, skipped: 1 });
    expect(h.state.leads.map((l) => l.phone)).toEqual(["+1 415-555-0102"]);
  });

  it.each(["4155550101", "+14155550101", "(415) 555-0101", "415.555.01.01"])(
    "skips a business that is a lead already, saved as %s (CAL-198)",
    async (saved) => {
      h.state.leads.push({ organizationId: "org-a", phone: saved }, { organizationId: "org-b", phone: "4155550102" });
      found("+1 415-555-0101", "+1 415-555-0102", "+1 (415) 555-0102", "+1 415-555-0201");
      expect((await scrape()).body).toMatchObject({ created: 2, skipped: 2 });
      expect(h.state.leads.slice(2).map((l) => l.phone)).toEqual(["+1 415-555-0102", "+1 415-555-0201"]);
    }
  );

  it("doesn't count the lead of a demo call", async () => {
    h.state.leads.push({ organizationId: "org-a", phone: "+14155550101", campaign: { name: "__DEMO__" } });
    found("+1 415-555-0101");
    expect((await scrape()).body).toMatchObject({ created: 1, skipped: 0 });
  });

  it("skips what isn't callable", async () => {
    found(undefined, "020 7946 0958", "+44 (0)20 7946 0958", "+1 415 555 0101 ext 5", "+44 20 7946 0958");
    const res = await scrape();
    expect(res.body).toMatchObject({ created: 1, skipped: 4 });
    expect(h.state.leads.map((l) => l.phone)).toEqual(["+44 20 7946 0958"]);
  });

  it("saves no lead if the blacklist can't be read", async () => {
    h.state.fail = true;
    found("+1 415-555-0101");
    expect((await scrape()).status).toBe(500);
    expect(h.state.leads).toEqual([]);
  });
});
