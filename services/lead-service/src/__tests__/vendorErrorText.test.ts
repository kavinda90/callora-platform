// CAL-092: Google's error text can hold the whole API key or customer data. It
// reaches no log, thrown error, response or stored row; status and code are logged.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";

const MARKER = "KEYMARKER-123";

const h = vi.hoisted(() => ({
  post: vi.fn(),
  generate: vi.fn(),
  lines: [] as unknown[],
  writes: [] as unknown[],
}));

vi.mock("@callora/shared", async () => {
  const log = (...a: unknown[]) => void h.lines.push(a);
  const write = async (args: unknown) => void h.writes.push(args);
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: {
      lead: {
        findFirst: async () => ({ id: "l1", businessName: "Acme", calls: [{ transcript: "hello" }] }),
        create: write,
        update: write,
      },
    },
    logger: { info: log, warn: log, error: log, debug: log },
    meterAndCharge: async () => undefined,
    assertWithinQuota: async () => undefined,
    isOrgClosed: async () => false,
    QuotaError: class extends Error {},
    setCircuitBreakerState: () => undefined,
  };
});
// The checks before Gemini have their own tests (qualifyGate.test.ts).
vi.mock("../lib/geminiGate.js", () => ({
  assertGeminiAllowed: async () => undefined,
  SpendCapCheckError: class extends Error {},
  SpendCapRefusedError: class extends Error {},
}));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "key-1" }));
vi.mock("axios", () => ({ default: { post: h.post } }));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel = () => ({ generateContent: h.generate });
  },
}));

import router from "../routes/internal.js";
import { PlacesService } from "../services/places.js";
import { GeminiService } from "../services/gemini.js";
import { scoreLead } from "../services/leadScorer.js";
import { validateGeminiKey, validateGoogleMapsKey } from "../lib/validateApiKeys.js";

const url = `https://google.test/v1?key=${MARKER}`;
const cause = () => Object.assign(new Error(`cause ${MARKER}`), { cause: { url } });

/** As axios throws it. */
const placesError = () =>
  Object.assign(new Error(`Consumer 'api_key:${MARKER}' has been suspended`), {
    cause: cause(),
    name: "AxiosError",
    code: "ERR_BAD_REQUEST",
    config: { url, headers: { "X-Goog-Api-Key": MARKER } },
    response: { status: 403, data: { error: { status: "PERMISSION_DENIED", message: `api_key:${MARKER}` } } },
  });

/** As the Gemini library throws it. */
const geminiError = () =>
  Object.assign(new Error(`Error fetching from ${url}: [403] api_key:${MARKER}`), {
    cause: cause(),
    status: 403,
    errorDetails: [{ metadata: { consumer: MARKER } }],
    response: { candidates: [MARKER] },
    config: { url },
  });

const text = (value: unknown) => inspect(value, { depth: 12, showHidden: true });

beforeEach(() => {
  h.lines.length = 0;
  h.writes.length = 0;
  h.post.mockReset().mockRejectedValue(placesError());
  h.generate.mockReset().mockRejectedValue(geminiError());
  for (const m of ["log", "warn", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...a) => void h.lines.push(a));
  }
});
afterEach(() => void vi.restoreAllMocks());

function expectClean(...more: unknown[]) {
  expect(text([h.lines, h.writes, ...more])).not.toContain(MARKER);
}

async function thrownBy(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected a failure");
}

describe("Places and Gemini failures", () => {
  it("Places: logs and throws the status and code only", async () => {
    const err = await thrownBy(() => new PlacesService().findLeads("coffee"));
    expect(err.message).toBe("Google Places API failed: access refused (status 403, PERMISSION_DENIED)");
    expect(err).toMatchObject({ status: 403, code: "PERMISSION_DENIED" });
    expect(err).not.toHaveProperty("cause");
    expect(text(h.lines)).toContain("403");
    expect(text(h.lines)).toContain("PERMISSION_DENIED");
    expectClean(err);
  });

  it("Gemini qualification: throws the status only", async () => {
    const err = await thrownBy(() => new GeminiService().qualifyLead("hello", "Acme"));
    expect(err.message).toBe("AI service unavailable: access refused (status 403)");
    expect(err).toMatchObject({ status: 403 });
    expect(err).not.toHaveProperty("cause");
    expectClean(err);
  });

  it("Gemini search queries and filtering: logs the status only, keeps the fallback", async () => {
    const gemini = new GeminiService();
    expect(await gemini.generateSearchQueries("plumbers")).toEqual(["plumbers"]);
    expect(await gemini.filterLeads([{ id: "a" }], "any")).toEqual(["a"]);
    expect(h.lines).toHaveLength(2);
    expect(text(h.lines)).toContain("status: 403");
    expectClean();
  });

  it("an answer that isn't JSON is not quoted", async () => {
    h.generate.mockResolvedValue({ response: { text: () => `${MARKER} is not JSON` } });
    const gemini = new GeminiService();
    const err = await thrownBy(() => gemini.qualifyLead("hello", "Acme"));
    await gemini.generateSearchQueries("plumbers");
    expect(text(h.lines)).toContain("unreadable response");
    expectClean(err);
  });

  it("lead scorer: logs the status only and falls back", async () => {
    const result = await scoreLead({ businessName: "Acme", phone: null, notes: null, enrichment: null, recentIntent: [] });
    expect(result.reason).toContain("heuristic");
    expect(text(h.lines)).toContain("status: 403");
    expectClean(result);
  });
});

describe("the internal routes", () => {
  let base = "";
  let close: () => void;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use("/internal", router);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((ok) => server.once("listening", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal`;
    close = () => {
      server.closeAllConnections();
      server.close();
    };
  });
  afterAll(() => close());

  it.each([
    ["scrape", { organizationId: "org-a", keyword: "cafe", location: "Austin" }],
    ["qualify", { organizationId: "org-a", leadId: "l1" }],
  ])("/%s answers 500 and keeps Google's text out of the answer, log and database", async (path, body) => {
    const res = await fetch(`${base}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const answer = await res.text();
    expect(res.status).toBe(500);
    expect(text(h.lines)).toContain("403");
    expect(h.writes).toEqual([]);
    expectClean(answer);
  });
});

describe("key validation", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => void (globalThis.fetch = realFetch));

  it("answers with fixed text when the request fails or Google sends text as the status", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(geminiError());
    const failed = [await validateGoogleMapsKey(MARKER), await validateGeminiKey(MARKER)];
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ status: `bad key ${MARKER}` })));
    const odd = await validateGoogleMapsKey("k");
    expect(odd.error).toBe("Google API returned status: unknown");
    expectClean(failed, odd);
  });

  it("sends the Gemini key in a header, not in the URL", async () => {
    const fake = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}"));
    globalThis.fetch = fake as unknown as typeof fetch;
    expect((await validateGeminiKey(MARKER)).valid).toBe(true);
    expect(fake.mock.calls[0][0]).not.toContain(MARKER);
    expect(fake.mock.calls[0][1]?.headers).toMatchObject({ "x-goog-api-key": MARKER });
  });
});
