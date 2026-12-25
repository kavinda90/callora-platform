/**
 * CAL-068 — the unauthenticated GoHighLevel embed and workflow routes are gone.
 *
 * Requests go through the real `createApp`. A removed route must fall through to
 * Express's own 404 without touching the database, a secret, the network or a
 * queue. The other GHL routes are called through the same app, so a broken test
 * app (or a recorder that records nothing) cannot pass.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

const LOCATION = "loc-active";
const WEBHOOK_SECRET = "ghl-webhook-test-secret";
const EMBED_SECRET = "ghl-embed-test-secret";

const h = vi.hoisted(() => {
  /** Every Prisma, secret, outbound and queue call, in order. */
  const effects: string[] = [];
  const prisma = new Proxy({} as Record<string, unknown>, {
    get: (_t, model) =>
      new Proxy({}, {
        get: (_m, method) => async (args?: { where?: { ghlLocationId?: string } }) => {
          const op = `${String(model)}.${String(method)}`;
          effects.push(`prisma ${op}`);
          // One ACTIVE connection, so the removed handlers would have had data to act on.
          if (op === "ghlConnection.findFirst") {
            return args?.where?.ghlLocationId === "loc-active" ? { organizationId: "org-a" } : null;
          }
          if (op.endsWith(".findMany")) return [];
          if (op.endsWith(".count")) return 0;
          return { id: "row-1", name: "Org A", businessName: "Acme", phone: "+15555550100" };
        },
      }),
  });
  return { effects, prisma };
});

vi.mock("@callora/shared", () => ({
  prisma: h.prisma,
  isOrgClosed: async () => false,
  getSecret: async (name: string) => {
    h.effects.push(`getSecret ${name}`);
    return process.env[name] ?? "";
  },
  // Neither refused login below gets as far as a user lookup.
  checkTenantSession: async () => ({ ok: false, status: 401, error: "Unauthorized" }),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  makeHealthHandler: () => (_req: unknown, res: { json: (b: unknown) => void }) => res.json({ ok: true }),
  wireObservabilityFront: () => () => undefined,
}));
vi.mock("bullmq", () => ({
  Queue: class {
    async add(name: string) {
      h.effects.push(`queue ${name}`);
      return { id: "job-1" };
    }
    on() {}
  },
  Worker: class {
    on() {}
  },
}));
vi.mock("ioredis", () => {
  class Redis {
    on() {}
  }
  return { Redis, default: Redis };
});

import { createApp } from "../app.js";

let server: http.Server;

beforeAll(async () => {
  vi.stubEnv("GHL_WEBHOOK_SECRET", WEBHOOK_SECRET);
  vi.stubEnv("GHL_EMBED_SECRET", EMBED_SECRET);
  vi.stubGlobal("fetch", async (url: unknown) => {
    h.effects.push(`fetch ${String(url)}`);
    return new Response("{}", { status: 200 });
  });
  server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  h.effects.length = 0;
});

/** `http.request`, not fetch: fetch is the recorder for outbound calls. */
function send(method: string, path: string, body?: string, headers: Record<string, string> = {}) {
  const { port } = server.address() as AddressInfo;
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers:
          body === undefined
            ? headers
            : { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

const hmac = (data: string, secret: string) => crypto.createHmac("sha256", secret).update(data).digest("hex");

describe("GET /api/ghl-embed/resolve is removed", () => {
  it.each([
    ["no parameters", ""],
    ["an active location id", `?locationId=${LOCATION}`],
    ["a correct HMAC token", `?locationId=${LOCATION}&token=${hmac(LOCATION, EMBED_SECRET)}`],
    ["a NUL location id", "?locationId=%00"],
  ])("404s with no side effects: %s", async (_name, query) => {
    const res = await send("GET", `/api/ghl-embed/resolve${query}`);

    expect(res.status).toBe(404);
    expect(res.text).toContain("Cannot GET"); // Express's fallthrough, not a handler's 404
    expect(h.effects).toEqual([]);
  });
});

describe("POST /api/ghl-workflow/trigger-call is removed", () => {
  const body = JSON.stringify({ locationId: LOCATION, contactId: "ghl-contact-1", customData: { campaignId: "camp-b" } });

  it.each<[string, Record<string, string>]>([
    ["no signature", {}],
    ["a correct signature", { "x-ghl-signature": hmac(body, WEBHOOK_SECRET) }],
    ["a wrong signature", { "x-ghl-signature": hmac(body, "attacker") }],
  ])("404s with no side effects: %s", async (_name, headers) => {
    const res = await send("POST", "/api/ghl-workflow/trigger-call", body, headers);

    expect(res.status).toBe(404);
    expect(res.text).toContain("Cannot POST");
    expect(h.effects).toEqual([]);
  });
});

describe("the other GHL routes still answer (positive control)", () => {
  it("accepts a signed webhook, and its secret and database use is recorded", async () => {
    const body = JSON.stringify({ type: "SomethingElse", locationId: LOCATION });
    const res = await send("POST", "/api/ghl-webhook", body, { "x-ghl-signature": hmac(body, WEBHOOK_SECRET) });

    expect(res.status).toBe(200);
    expect(h.effects).toEqual([
      "getSecret GHL_WEBHOOK_SECRET",
      "prisma ghlConnection.findFirst",
      "prisma ghlSyncEvent.create",
    ]);
  });

  it("GET /api/ghl-oauth/callback with no code is 400", async () => {
    const res = await send("GET", "/api/ghl-oauth/callback");
    expect(res.status).toBe(400);
    expect(res.text).toBe("Missing code or state");
  });

  it("GET /api/ghl/connection with no login is 401", async () => {
    const res = await send("GET", "/api/ghl/connection");
    expect(res.status).toBe(401);
    expect(h.effects).toEqual([]);
  });

  it.each(["/internal/ghl/push/call-log", "/internal/ghl/push/booking"])("POST %s with an empty body is 400", async (path) => {
    const res = await send("POST", path, "{}");
    expect(res.status).toBe(400);
    expect(JSON.parse(res.text)).toEqual({ error: "missing_fields" });
  });
});
