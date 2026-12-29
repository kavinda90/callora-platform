/**
 * CAL-130 — who may register a sender domain, and when one is given up again.
 * Real routes and job on a fake database, with a stand-in for Resend.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { prisma } from "@callora/shared";
import router from "../routes/coldEmailDomains.js";
import { isOwnDomain, releaseUnusedDomains } from "../lib/domainRelease.js";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "dummy" }));
vi.mock("node:timers/promises", () => ({ setTimeout: async () => undefined }));
const limited = vi.hoisted(() => ({ count: 0 }));
vi.mock("../middleware/orgRateLimit.js", () => ({ orgRateLimit: () => (_q: unknown, _s: unknown, next: () => void) => (limited.count++, next()) }));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: req.headers["x-org"], role, ...operator };
    next();
  },
}));

type Row = Record<string, any>;
let role = "ADMIN";
let operator: Row = {};
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  failOnce(model: string, op: string): void;
  after(model: string, op: string, fn: () => void): void;
  onRaw(fn: (sql: string) => unknown): void;
};

const NOW = new Date("2027-01-31T06:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const domain = (id: string, more: Row = {}) =>
  db.seed("coldEmailDomain", {
    id, domain: `${id}.test`, organizationId: "a", resendDomainId: `r-${id}`, status: "PENDING_DNS", warmupStartedAt: null,
    spfVerified: false, dkimVerified: false, dmarcVerified: false, lastVerifiedAt: null, reputationScore: 100,
    cooldownUntil: null, createdAt: daysAgo(1), ...more,
  });
const sender = (domainId: string, id = `s-${domainId}`) => db.seed("coldEmailSender", { id, domainId, status: "ACTIVE" });
const ids = () => db.rows("coldEmailDomain").map((d) => d.id).sort();

/** Requests to Resend, and its answers by method. */
let asked: string[] = [];
let answers: Record<string, [number, unknown]> = {};
const realFetch = globalThis.fetch;
let server: Server;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(router);
  await new Promise<void>((ok) => (server = app.listen(0, "127.0.0.1", ok)));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (!String(url).startsWith("https://api.resend.com")) return realFetch(url, init);
    asked.push(`${init.method} ${String(url).slice("https://api.resend.com".length)}`);
    const [status, body] = answers[init.method!];
    return new Response(JSON.stringify(body), { status });
  });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise((ok) => server.close(ok));
});
beforeEach(() => {
  role = "ADMIN";
  operator = {};
  db.reset();
  db.onRaw(() => []);
  db.seed("organization", { id: "a", gdprDeletedAt: null }, { id: "b", gdprDeletedAt: null });
  asked = [];
  answers = {
    POST: [201, { id: "new", records: [] }],
    GET: [200, { id: "x", status: "pending", records: [] }],
    DELETE: [200, { deleted: true }],
  };
});

const call = async (method: string, path: string, body?: object, org = "a") => {
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-org": org },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const register = (name: string, org?: string) => call("POST", "/", { domain: name }, org);

it("only an admin registers or deletes a domain", async () => {
  domain("mine");
  role = "MEMBER";
  limited.count = 0;
  for (const refused of [await register("new.test"), await call("DELETE", "/mine")]) {
    expect(refused).toEqual({ status: 403, body: { error: "forbidden", explanation: "Only an admin of your organisation can do this." } });
  }
  expect(ids()).toEqual(["mine"]);
  expect(asked).toEqual([]);
  // Nor does it use up what the admins may do.
  expect(limited.count).toBe(0);
});

describe("registering", () => {
  it.each(["callora.io", "mail.callora.ai", "A.B.Callora.com", "x.redot.global", "redotglobal.agency", "mail.redotglobal.agency"])("%s is ours", async (name) => {
    expect(await register(name)).toMatchObject({ status: 400, body: { error: "primary_domain_blocked" } });
    expect(asked).toEqual([]);
  });

  it.each(["get-callora.com", "notcallora.ai", "callora.ai.example.test"])("%s isn't", (name) => {
    expect(isOwnDomain(name)).toBe(false);
  });

  it.each([
    ["mail.bad.test", "SUSPENDED", "b", 409],
    ["a.mail.bad.test", "SUSPENDED", "b", 409],
    ["notbad.test", "SUSPENDED", "b", 201],
    ["mail.bad.test", "WARMING", null, 409],
    ["mail.bad.test", "WARMING", "b", 201],
  ])("%s next to a %s bad.test of %s: %i", async (name, status, organizationId, answer) => {
    domain("bad", { status, organizationId });
    expect((await register(name)).status).toBe(answer);
  });

  it("the domain above a suspended one is refused too", async () => {
    domain("x", { domain: "mail.bad.test", status: "SUSPENDED" });
    expect((await register("bad.test")).body.error).toBe("domain_not_available");
  });

  it("at most five unverified ones; verified ones don't count", async () => {
    for (let i = 0; i < 4; i++) domain(`d${i}`);
    domain("ok", { status: "ACTIVE", warmupStartedAt: daysAgo(9) });
    expect((await register("five.test")).status).toBe(201);
    expect((await register("six.test")).body.error).toBe("too_many_unverified");
    expect((await register("six.test", "b")).status).toBe(201);
  });

  it("one that can't be stored isn't left at Resend", async () => {
    db.failOnce("coldEmailDomain", "create");
    expect((await register("new.test")).status).toBe(500);
    expect(asked).toEqual(["POST /domains", "DELETE /domains/new"]);
  });
});

describe("a customer deletes a domain", () => {
  it("at Resend and here, with its mailboxes and an audit row", async () => {
    domain("d");
    sender("d");
    expect((await call("DELETE", "/d")).status).toBe(204);
    expect(asked).toEqual(["DELETE /domains/r-d"]);
    expect([ids(), db.rows("coldEmailSender")]).toEqual([[], []]);
    expect(db.rows("auditLog")).toMatchObject([{ action: "COLD_DOMAIN_DELETE", actorId: "u", organizationId: "a" }]);
    expect(db.rows("auditLog")[0].metadata).not.toHaveProperty("byOperator");
  });

  it("the row says so if an operator did it (CAL-276)", async () => {
    domain("d");
    operator = { impersonatedBy: "p" };
    expect((await call("DELETE", "/d")).status).toBe(204);
    expect(db.rows("auditLog")).toMatchObject([{ actorId: "u", target: "operator:p", metadata: { domain: "d.test", byOperator: true } }]);
  });

  it.each([
    ["another customer's", {}, "b", 404],
    ["one of our shared ones", { organizationId: null }, "a", 404],
    ["a suspended one", { status: "SUSPENDED" }, "a", 409],
    ["one that is cooling down", { status: "COOLDOWN" }, "a", 409],
  ])("not %s", async (_name, more, org, status) => {
    domain("d", more);
    expect((await call("DELETE", "/d", undefined, org)).status).toBe(status);
    expect([ids(), asked]).toEqual([["d"], []]);
  });

  it("not one that has sent, nor one with a mailbox that an operator paused", async () => {
    domain("d");
    sender("d");
    db.seed("coldSend", { id: "e", senderId: "s-d" });
    expect((await call("DELETE", "/d")).body.error).toBe("domain_has_sent");
    domain("p");
    sender("p");
    db.seed("auditLog", { id: "l", entity: "ColdEmailSender", entityId: "s-p", action: "COLD_SENDER_PAUSED_BY_OPERATOR", createdAt: NOW });
    expect((await call("DELETE", "/p")).body.error).toBe("sender_paused_by_callora");
    expect([ids(), asked]).toEqual([["d", "p"], []]);
  });

  it("if Resend fails nothing changes; one already gone there can be deleted", async () => {
    domain("d");
    answers.DELETE = [500, { message: "internal text" }];
    const res = await call("DELETE", "/d");
    expect([res.status, ids()]).toEqual([502, ["d"]]);
    expect(JSON.stringify(res.body)).not.toContain("internal text");
    answers.DELETE = [404, {}];
    expect((await call("DELETE", "/d")).status).toBe(204);
  });
});

describe("the daily job", () => {
  const run = () => releaseUnusedDomains(NOW, 0);

  it("gives up domains never verified in 14 days, and no others", async () => {
    domain("old", { createdAt: daysAgo(15) });
    domain("old2", { createdAt: daysAgo(15), status: "VERIFYING" });
    domain("young", { createdAt: daysAgo(13) });
    domain("once", { createdAt: daysAgo(99), status: "VERIFYING", warmupStartedAt: daysAgo(80) });
    domain("stopped", { createdAt: daysAgo(99), status: "SUSPENDED" });
    domain("pool", { createdAt: daysAgo(99), organizationId: null });
    domain("held", { createdAt: daysAgo(99) });
    sender("held");
    db.seed("auditLog", { id: "l", entity: "ColdEmailSender", entityId: "s-held", action: "COLD_SENDER_PAUSED_BY_OPERATOR", createdAt: NOW, metadata: {} });
    await run();
    expect(ids()).toEqual(["held", "once", "pool", "stopped", "young"]);
    expect(db.rows("auditLog").map((r) => r.metadata.cause)).toEqual([undefined, "never_verified", "never_verified"]);
  });

  it("starts one whose records turn out to be right", async () => {
    domain("old", { createdAt: daysAgo(15) });
    answers.GET = [200, { id: "x", status: "verified", records: [] }];
    await run();
    expect(db.rows("coldEmailDomain")).toMatchObject([{ id: "old", status: "WARMING" }]);
    expect(asked).toEqual(["GET /domains/r-old"]);
  });

  it("keeps one verified while it was looking, and one that Resend can't tell about", async () => {
    domain("old", { createdAt: daysAgo(15) });
    answers.GET = [500, {}];
    await run();
    expect([ids(), asked]).toEqual([["old"], ["GET /domains/r-old"]]);

    answers.GET = [200, { id: "x", status: "pending", records: [] }];
    asked = [];
    // Someone's verify press ends just before the row is locked.
    db.after("coldEmailDomain", "findMany", () => {
      db.after("coldEmailDomain", "findMany", () => {
        void prisma.coldEmailDomain.update({ where: { id: "old" }, data: { status: "WARMING", warmupStartedAt: NOW } });
      });
    });
    await run();
    expect([ids(), asked]).toEqual([["old"], ["GET /domains/r-old"]]);
  });

  it("removes a deleted customer's domains, also after sending, and keeps the name of a suspended one", async () => {
    db.reset();
    db.onRaw(() => []);
    db.seed("organization", { id: "a", gdprDeletedAt: NOW }, { id: "b", gdprDeletedAt: null });
    domain("sent", { status: "ACTIVE", warmupStartedAt: daysAgo(30) });
    sender("sent");
    db.seed("coldSend", { id: "e", senderId: "s-sent" });
    domain("bad", { status: "SUSPENDED" });
    sender("bad");
    domain("other", { organizationId: "b", status: "ACTIVE", warmupStartedAt: daysAgo(30) });
    await run();
    expect(db.rows("coldEmailDomain")).toMatchObject([{ id: "bad", resendDomainId: null }, { id: "other", resendDomainId: "r-other" }]);
    expect(db.rows("coldEmailSender")).toEqual([]);
    asked = [];
    await run();
    expect(asked).toEqual([]);
  });

  it("one failure doesn't stop the rest", async () => {
    domain("one", { createdAt: daysAgo(15) });
    domain("two", { createdAt: daysAgo(15) });
    db.failOnce("coldEmailDomain", "delete");
    await run();
    expect(ids()).toHaveLength(1);
  });
});
