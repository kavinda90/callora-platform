/**
 * CAL-070 — no GHL connection is saved and the Zapier token is refused for an
 * organisation that is being deleted. Real routes, state check and token
 * exchange; real `isOrgClosed` on a fake database that honours the filters.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import crypto from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { prisma } from "@callora/shared";
import { ghlOauthRouter } from "../routes/ghlPublic.js";
import webhooksRouter from "../routes/webhooks.js";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  return {
    getSecret: vi.fn(async (name: string) => `test-${name}`),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
});

process.env.SECRETS_ENCRYPTION_KEY = "ab".repeat(32);
vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
  isOrgClosed: (await vi.importActual<any>("../../../../shared/src/quota/index")).isOrgClosed,
  getSecret: h.getSecret,
  logger: h.log,
}));
vi.mock("../lib/queue.js", () => ({ tenantWebhookQueue: { add: vi.fn() }, redisConnection: {} }));

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  writes: string[];
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  failOnce(model: string, op: string): void;
}
const db = prisma as unknown as FakeDb;
const realFetch = globalThis.fetch;
const vendorCalls: string[] = [];
vi.stubGlobal("fetch", async (input: any, init?: any) => {
  if (String(input).startsWith("http://127.0.0.1")) return realFetch(input, init);
  vendorCalls.push(String(input));
  return new Response(
    JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600, locationId: "loc-1", scope: "s" }),
    { status: 200 },
  );
});

let server: Server;
let base = "";
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/ghl-oauth", ghlOauthRouter);
  app.use("/api/webhooks", webhooksRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  db.reset();
  vendorCalls.length = 0;
  h.getSecret.mockClear();
  Object.values(h.log).forEach((f) => f.mockClear());
  for (const [org, mark] of [["a", new Date()], ["b", null]] as const) {
    db.seed("organization", { id: org, gdprDeletedAt: mark, zapierTriggerToken: `zap_${org}` });
    db.seed("tenantWebhook", { id: `wh-${org}`, organizationId: org, active: true, deletedAt: null });
  }
});

function state(organizationId: string) {
  const body = Buffer.from(JSON.stringify({ organizationId, ts: Date.now(), kind: "ghl", key: crypto.createHash("sha256").update("k").digest("base64url") })).toString("base64url");
  return `${body}.${crypto.createHmac("sha256", process.env.NEXTAUTH_SECRET!).update(body).digest("base64url")}`;
}

const callback = (org: string) =>
  realFetch(`${base}/api/ghl-oauth/callback?code=c0de&state=${state(org)}`, { redirect: "manual", headers: { cookie: "callora_connect_ghl=k" } });

describe("GET /api/ghl-oauth/callback", () => {
  it("marked: 400, no secret read, token exchange or connection", async () => {
    const res = await callback("a");

    expect(res.status).toBe(400);
    expect(await res.text()).toBe("This account can no longer be connected.");
    expect(h.getSecret).not.toHaveBeenCalled();
    expect(vendorCalls).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it("control, unmarked: exchanges the code and saves the connection", async () => {
    const res = await callback("b");

    expect(res.status).toBe(302);
    expect(vendorCalls).toHaveLength(1);
    expect(db.rows("ghlConnection")).toEqual([expect.objectContaining({ organizationId: "b", status: "ACTIVE" })]);
  });

  it("an unknown organisation gets no connection", async () => {
    expect((await callback("ghost")).status).toBe(400);
    expect(vendorCalls).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it("a failed lookup: 500, no token exchange and no connection", async () => {
    db.failOnce("organization", "findUnique");

    expect((await callback("b")).status).toBe(500);

    expect(vendorCalls).toEqual([]);
    expect(db.writes).toEqual([]);
    expect(inspect(h.log.error.mock.calls, { depth: 6 })).not.toContain("c0de");
  });
});

describe("Zapier token", () => {
  const subscribe = (org: string) =>
    realFetch(`${base}/api/webhooks/zapier/subscribe?token=zap_${org}&url=https://hooks.zapier.test/x&event=LEAD_QUALIFIED`, { method: "POST" });
  const unsubscribe = (org: string) =>
    realFetch(`${base}/api/webhooks/zapier/unsubscribe?token=zap_${org}&webhookId=wh-${org}`, { method: "DELETE" });

  it("a wrong one is 401 and changes nothing, also for a webhook that exists", async () => {
    expect((await subscribe("wrong")).status).toBe(401);
    const url = `${base}/api/webhooks/zapier/unsubscribe?token=zap_wrong&webhookId=wh-b`;
    expect((await realFetch(url, { method: "DELETE" })).status).toBe(401);
    expect(db.writes).toEqual([]);
  });

  it("marked: subscribe is 401 and creates nothing", async () => {
    expect((await subscribe("a")).status).toBe(401);
    expect(db.writes).toEqual([]);
  });

  it("control, unmarked: subscribe creates the webhook", async () => {
    expect((await subscribe("b")).status).toBe(201);
    expect(db.writes).toEqual(["tenantWebhook.create", "auditLog.create"]);
  });

  it("marked: unsubscribe is 401 and changes nothing", async () => {
    expect((await unsubscribe("a")).status).toBe(401);
    expect(db.writes).toEqual([]);
    expect(db.row("tenantWebhook", "wh-a")).toMatchObject({ active: true, deletedAt: null });
  });

  it("control, unmarked: unsubscribe removes the webhook", async () => {
    expect((await unsubscribe("b")).status).toBe(200);
    expect(db.row("tenantWebhook", "wh-b")!.active).toBe(false);
  });
});
