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
      campaign: { findFirst: async () => ({ id: "c1" }) },
      lead: {
        findFirst: async () => ({ id: "l1", businessName: "Acme", calls: [{ transcript: "hello" }] }),
        create: write,
        update: write,
      },
    },
    logger: { info: log, warn: log, error: log, debug: log },
    meterAndCharge: async () => undefined,
    assertWithinQuota: async () => ({ leadsLeft: null }),
    isOrgClosed: async () => false,
    QuotaError: class extends Error {},
    setCircuitBreakerState: () => undefined,
  };
});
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
import { reserveGemini } from "@callora/shared";

// The stub's budget allows everything; the checks have their own tests.
const budget = () => reserveGemini("org-a");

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
    const err = await thrownBy(async () =>
      new GeminiService().qualifyLead("hello", "Acme", await budget()));
    expect(err.message).toBe("AI service unavailable: access refused (status 403)");
    expect(err).toMatchObject({ status: 403 });
    expect(err).not.toHaveProperty("cause");
    expectClean(err);
  });

  it("an answer that isn't JSON is not quoted", async () => {
    h.generate.mockResolvedValue({ response: { text: () => `${MARKER} is not JSON` } });
    const err = await thrownBy(async () => new GeminiService().qualifyLead("hello", "Acme", await budget()));
    expect(err.message).toContain("unreadable response");
    expectClean(err);
  });

  it("lead scorer: logs the status only and falls back", async () => {
    const result = await scoreLead({ businessName: "Acme", phone: null, notes: null, enrichment: null, recentIntent: [] }, await budget());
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
    ["scrape", { organizationId: "org-a", campaignId: "c1", keyword: "cafe", location: "Austin" }],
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
