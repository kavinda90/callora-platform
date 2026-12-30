/**
 * CAL-070 harness: the real shared quota, session and error code on a fake
 * database, with every vendor request (axios, fetch, Gemini) recorded. The mark
 * on the organisation is the only difference between a case and its control.
 */
import { inspect } from "node:util";
import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { vi } from "vitest";
import express from "express";
import { createDb, MARKED_AT } from "./closedOrgDb";

export const db = createDb();

/** Outgoing requests to any vendor or other service. */
export const vendor: string[] = [];
/** Everything handed to the logger or the console. */
export const logs: unknown[] = [];

export const ORG = "org-a";
export const LEAD_PHONE = "+14155552671";
export const POOL_PRESENCE = "+14155550199";
export const WEBHOOK_SECRET = "closed-org-webhook-secret";
export const AUTH_SECRET = "closed-org-auth-secret-0123456789";

export async function sharedMock() {
  const quota = await vi.importActual<any>("../../../../../shared/src/quota/index");
  const auth = await vi.importActual<any>("../../../../../shared/src/auth/index");
  const errors = await vi.importActual<any>("../../../../../shared/src/errors");
  const limits = await vi.importActual<any>("../../../../../shared/src/quota/gemini");
  const claims = await vi.importActual<any>("../../../../../shared/src/claims/index");
  const log = (...args: unknown[]) => void logs.push(args);
  const logger = { info: log, warn: log, error: log, debug: log, child: () => logger };
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    ...(await (await import("./realPhone")).realPhone()),
    ...quota,
    ...limits,
    // CAL-174's limits are tested in geminiLimits.test.ts; here every request is allowed.
    reserveSpend: spend,
    releaseSpend: async () => undefined,
    reserveGemini: async () => ({ next: async () => undefined, record: async () => undefined }),
    ...claims,
    internalHeaders: (await vi.importActual<any>("../../../../../shared/src/internal")).internalHeaders,
    giveUp: new AbortController().signal,
    checkTenantSession: auth.checkTenantSession,
    ...errors,
    prisma: db.prisma,
    logger,
    watchWorker: () => undefined,
    setCircuitBreakerState: () => undefined,
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
    withSpan: (...a: unknown[]) => (a[a.length - 1] as () => unknown)(),
  };
}

export const axiosMock = {
  request: vi.fn(),
  post: vi.fn(),
  get: vi.fn(),
  delete: vi.fn(),
};

export const fetchMock = vi.fn();
/** The spend cap, asked before each real call (CAL-069). */
export const spend = vi.fn();
export const gemini = { generateContent: vi.fn(), embedContent: vi.fn() };

export function geminiMock() {
  return {
    GoogleGenerativeAI: class {
      getGenerativeModel() {
        return gemini;
      }
    },
  };
}

export function resetWorld() {
  db.reset();
  vendor.length = 0;
  spend.mockReset().mockResolvedValue(undefined);
  logs.length = 0;

  axiosMock.request.mockReset();
  axiosMock.post.mockReset().mockImplementation(async (url: string) => {
    vendor.push(`axios.post ${url}`);
    if (url.endsWith("/phone-number")) return { data: { id: "vapi-num-new", number: "+14155550123" } };
    return { data: { id: "vapi-call-1" } };
  });
  axiosMock.get.mockReset().mockImplementation(async (url: string) => {
    vendor.push(`axios.get ${url}`);
    return { data: { status: "ended", durationSeconds: 61, transcript: "WORDS-demo", analysis: { summary: "WORDS-sum" } } };
  });
  axiosMock.delete.mockReset().mockImplementation(async (url: string) => {
    vendor.push(`axios.delete ${url}`);
    return { data: {} };
  });
  fetchMock.mockReset().mockImplementation(async (url: unknown) => {
    vendor.push(`fetch ${String(url)}`);
    return new Response(
      JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600, interestScore: 80, spam_score: 5 }),
      { status: 200 }
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  gemini.generateContent.mockReset().mockImplementation(async () => {
    vendor.push("gemini.generateContent");
    return { response: { text: () => JSON.stringify({ estOutcome: "BOOKED", reason: "r" }) } };
  });
  gemini.embedContent.mockReset().mockImplementation(async () => {
    vendor.push("gemini.embedContent");
    return { embedding: { values: [0.1, 0.2] } };
  });

  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args));
  }

  process.env.DNC_HASH_PEPPER = "test-pepper";
  process.env.NEXTAUTH_SECRET = AUTH_SECRET;

  db.seed("plan", { id: "plan-1", tier: "PRO", monthlyCallQuota: 1000, maxCallsPerMonth: 1000 });
  db.seed("organization", {
    id: ORG,
    name: "Acme",
    status: "ACTIVE",
    gdprDeletedAt: null,
    sandboxMode: false,
    aiCallerName: "Alex",
    aiCallerCompany: "Acme",
    aiCallerPhone: "+14155550000",
    aiSystemPrompt: "Be helpful.",
  });
  db.seed("subscription", { id: "sub-a", organizationId: ORG, planId: "plan-1" });
  db.seed("contact", { id: "contact-1", organizationId: ORG, email: "p@prospect.test" });
  db.seed("campaign", { id: "camp-1", organizationId: ORG, name: "Spring", status: "RUNNING", jobId: "run-1", retryDelayHours: 24 });
  db.seed("lead", {
    status: "NEW",
    callAttempts: 0,
    deletedAt: null,
    id: "lead-1",
    organizationId: ORG,
    campaignId: "camp-1",
    contactId: "contact-1",
    businessName: "Biz",
    phone: LEAD_PHONE,
    industry: null,
    consentGiven: true,
    doNotCall: false,
  });
  db.seed("orgVapiNumber", {
    id: "num-row",
    organizationId: ORG,
    vapiPhoneNumberId: "vapi-num-own",
    e164: "+14155550100",
    status: "ACTIVE",
  });
  // An area-code match: choosing it writes usage stats before the meter runs.
  db.seed("localPresenceNumber", {
    id: "lp-1",
    organizationId: ORG,
    areaCode: "415",
    status: "ACTIVE",
    vapiPhoneNumberId: "vapi-num-local",
    e164: POOL_PRESENCE,
    callsLast30d: 0,
  });
}

export const mark = (id = ORG) => void (db.row("organization", id).gdprDeletedAt = MARKED_AT);

/** Both ways the organisation is read: `isOrgClosed` uses findUnique, `isOrgBlocked` findMany. */
export const failOrgLookup = () => {
  for (const op of ["findUnique", "findMany"]) {
    db.failures.set(`organization.${op}`, new Error(`Invalid \`prisma.organization.${op}()\` invocation`));
  }
};

export const logText = () => inspect(logs, { depth: 8, breakLength: Infinity });

/** One server and one kept-alive connection per test file. */
export async function serve(mount: (app: express.Express) => void) {
  const app = express();
  mount(app);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

  function request(method: string, path: string, body?: string, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; text: string; body: any }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method,
          path,
          agent,
          headers: body === undefined
            ? headers
            : { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers },
        },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => {
            let parsed: unknown = text;
            try {
              parsed = JSON.parse(text);
            } catch {
              /* plain text */
            }
            resolve({ status: res.statusCode ?? 0, text, body: parsed });
          });
        }
      );
      req.on("error", reject);
      req.end(body);
    });
  }

  return {
    post: (path: string, payload: unknown, headers?: Record<string, string>) =>
      request("POST", path, JSON.stringify(payload), headers),
    get: (path: string, headers?: Record<string, string>) => request("GET", path, undefined, headers),
    /** A Vapi event signed with the real HMAC scheme. */
    webhook(message: unknown) {
      const body = JSON.stringify({ message });
      const signature = crypto.createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
      return request("POST", "/api/vapi/webhook", body, { "x-vapi-signature": signature });
    },
    async close() {
      agent.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
