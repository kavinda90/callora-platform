/**
 * CAL-126 / CAL-042 — a domain's status comes from reading it at Resend
 * (criteria 1 to 6), a stopped sender domain stays stopped, no domain sends
 * without verification, and every status change is audited (criteria 7 to 16
 * and 23). CAL-046 — the daily job doesn't overwrite a score saved meanwhile.
 *
 * Real routes and workers on a fake database. Resend, billing, calling, Gemini,
 * Postmaster, SNDS and the queues are stand-ins. The Resend stand-in's verify
 * call returns only an ID, as the SDK's types say.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { prisma, logger } from "@callora/shared";
import domainsRouter, { senderRouter } from "../routes/coldEmailDomains.js";
import adminRouter from "../routes/coldEmailAdmin.js";
import resendRouter from "../routes/resendWebhook.js";
import { coldWarmupTick } from "../workers/coldWarmupWorker.js";
import { coldSendDispatch } from "../workers/coldSendWorker.js";
import { outreachTick } from "../workers/outreachOrchestratorWorker.js";
import { allocateSender } from "../lib/senderPool.js";
import { deleteSender, patchSenderAsOperator } from "../lib/senderHold.js";
import { nothingLeftToSendFrom } from "../lib/poolUse.js";
import { ownsSenderAddress } from "../lib/senderAddress.js";
import { verifyOutcome } from "../lib/domainCheck.js";
import { svixHeaders, EMAIL_KEY } from "./helpers/svix.js";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  process.env.COLD_EMAIL_TRACK_SECRET = "cal126-track-secret-0123456789abcdef";
  process.env.BILLING_SERVICE_URL = "http://billing.test";
  process.env.CALLING_SERVICE_URL = "http://calling.test";
  process.env.COLD_EMAIL_SENDING_ENABLED = "true";
  return {
    postmaster: vi.fn(async (_domain: string): Promise<unknown> => null),
    snds: vi.fn(async (): Promise<unknown[]> => []),
    sleep: vi.fn(async (_ms: number): Promise<void> => undefined),
    reportError: vi.fn(),
    /** Only the tests about the rate limits switch them on. */
    limits: false,
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const fake = (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb();

  // The fake has no `decrement`, no `_count` and no domain-to-senders relation.
  const plain = (data: any) =>
    Object.fromEntries(
      Object.entries(data).map(([k, v]: [string, any]) => [
        k,
        v && typeof v === "object" && "decrement" in v ? { increment: -v.decrement } : v,
      ]),
    );
  const withSenders = (include: any, row: any) =>
    row && {
      ...row,
      ...(include?.senders ? { senders: fake.rows("coldEmailSender").filter((s: any) => s.domainId === row.id) } : {}),
      ...(include?._count ? { _count: { senders: fake.rows("coldEmailSender").filter((s: any) => s.domainId === row.id).length } } : {}),
    };
  const domains = (fake: any) => ({
    findFirst: async ({ include, ...args }: any) => withSenders(include, await fake.coldEmailDomain.findFirst(args)),
    findUnique: async ({ include, ...args }: any) => withSenders(include, await fake.coldEmailDomain.findUnique(args)),
    findMany: async ({ include, ...args }: any = {}) =>
      (await fake.coldEmailDomain.findMany(args)).map((r: any) => withSenders(include, r)),
    count: (args: any) => fake.coldEmailDomain.count(args),
    create: (args: any) => fake.coldEmailDomain.create(args),
    update: ({ data, ...args }: any) => fake.coldEmailDomain.update({ ...args, data: plain(data) }),
    updateMany: (args: any) => fake.coldEmailDomain.updateMany(args),
  });
  const clientOver = (db: any): any =>
    new Proxy(db, {
      get: (target, prop: string) => {
        if (prop === "coldEmailDomain") return domains(target);
        if (prop === "$transaction") {
          // The fake's own takes a failed transaction's writes back.
          return async (arg: any) =>
            typeof arg === "function" ? fake.$transaction((tx: any) => arg(clientOver(tx))) : Promise.all(arg);
        }
        return target[prop];
      },
    });
  const client = clientOver(fake);
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: client,
    reportError: h.reportError,
    isOrgClosed: quota.isOrgClosed,
    isOrgBlocked: quota.isOrgBlocked,
    findBlockedOrgs: quota.findBlockedOrgs,
    meterAndCharge: quota.meterAndCharge,
    QuotaExceededError: quota.QuotaExceededError,
  };
});
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: async () => ({ response: { text: () => "Nice shop.", usageMetadata: {} } }) };
    }
  },
}));
vi.mock("../config.js", () => ({
  getServiceSecret: async (name: string) => {
    if (name === "RESEND_WEBHOOK_SECRET") return `whsec_${Buffer.from("email-route-signing-key-0123456789").toString("base64")}`;
    if (name === "COLD_EMAIL_ADMIN_TOKEN") return "admin-token";
    return "dummy";
  },
}));
vi.mock("../lib/postmaster.js", async (original) => ({
  ...(await original<object>()),
  fetchYesterdayStats: h.postmaster,
}));
vi.mock("../middleware/orgRateLimit.js", async (original) => {
  const real = await original<typeof import("../middleware/orgRateLimit.js")>();
  return {
    orgRateLimit: (opts: Parameters<typeof real.orgRateLimit>[0]) => {
      const limiter = real.orgRateLimit(opts);
      return (req: any, res: any, next: () => void) => (h.limits ? limiter(req, res, next) : next());
    },
  };
});
vi.mock("node:timers/promises", () => ({ setTimeout: h.sleep }));
vi.mock("../lib/snds.js", async (original) => ({ ...(await original<object>()), fetchSnds: h.snds }));
vi.mock("../lib/webhookEmit.js", () => ({ emitTenantEvent: async () => undefined }));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: `user-${req.headers["x-org"]}`, ...(req.headers["x-operator"] && { impersonatedBy: req.headers["x-operator"] }), organizationId: req.headers["x-org"], role: "ADMIN" };
    next();
  },
}));
vi.mock("../lib/queue.js", () => {
  const queue = { add: async () => undefined };
  return { redisConnection: {}, coldReplyQueue: queue, coldSendQueue: queue, outreachTickQueue: queue };
});

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  writes: string[];
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  snapshot(): Record<string, Row[]>;
  failOnce(model: string, op: string): void;
  after(model: string, op: string, fn: () => void): void;
  onRaw(fn: (sql: string) => unknown): void;
}
const db = prisma as unknown as FakeDb;

// ---------------------------------------------------------------------------
// The outside world
// ---------------------------------------------------------------------------
const CANARY = "CANARY-9f3a-internal";
const realFetch = globalThis.fetch;
const resendCalls: string[] = [];
const mails: Row[] = [];
const billing: string[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Set by a test to change what Resend does for a domain call. */
let resendDomains: ((call: string, signal?: AbortSignal) => Response | Promise<Response> | undefined) | undefined;

vi.stubGlobal("fetch", async (input: any, init?: any) => {
  const url = String(input);
  if (url.startsWith("https://api.resend.com")) {
    const call = `${init.method} ${url.slice("https://api.resend.com".length)}`;
    resendCalls.push(call);
    if (call === "POST /emails") {
      mails.push(JSON.parse(init.body));
      return json({ id: `re-${mails.length}` });
    }
    const special = await resendDomains?.(call, init.signal);
    if (special) return special;
    if (call.endsWith("/verify")) return json({ object: "domain", id: "rd" });
    return json({ id: "rd", name: "x.test", status: "pending", records: [] });
  }
  if (url.startsWith("http://billing.test")) {
    billing.push(url.slice("http://billing.test".length));
    return json({});
  }
  return realFetch(input, init);
});

let server: Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use("/api/email", resendRouter);
  app.use(express.json());
  app.use("/domains", domainsRouter);
  app.use("/senders", senderRouter);
  app.use("/admin", adminRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const m of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, m).mockImplementation(() => undefined);
  }
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  db.reset();
  resendCalls.length = 0;
  mails.length = 0;
  billing.length = 0;
  resendDomains = undefined;
  h.postmaster.mockReset().mockResolvedValue(null);
  h.snds.mockReset().mockResolvedValue([]);
  h.sleep.mockClear();
  h.reportError.mockClear();
  h.limits = false;
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const STATUSES = ["PENDING_DNS", "VERIFYING", "WARMING", "ACTIVE", "COOLDOWN", "SUSPENDED"] as const;
type Status = (typeof STATUSES)[number];
const SENDS: Status[] = ["WARMING", "ACTIVE"];

const HOUR = 3600_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const ahead = (ms: number) => new Date(Date.now() + ms);
const YES = { spfVerified: true, dkimVerified: true, dmarcVerified: true };
const NO = { spfVerified: false, dkimVerified: false, dmarcVerified: false };

function seedDomain(id: string, over: Row = {}) {
  db.seed("coldEmailDomain", {
    id, domain: `${id}.test`, organizationId: "a", resendDomainId: `rd-${id}`, status: "ACTIVE",
    ...YES, cooldownUntil: null, warmupStartedAt: null, reputationScore: 100, consecutiveBadDays: 0,
    dailyCapCurrent: 100, dailyCapTarget: 200, warmupRampPerDay: 20, sentToday: 0, rotationWeight: 1,
    notes: null, lastVerifiedAt: ago(HOUR), ...over,
  });
}
function seedSender(id: string, domainId: string) {
  db.seed("coldEmailSender", { id, domainId, status: "ACTIVE", fromEmail: `hi@${domainId}.test`, replyToEmail: null, sentToday: 0, dailyCap: 100 });
}
const domain = (id = "d") => db.row("coldEmailDomain", id)!;
const set = (id: string, data: Row) =>
  void prisma.coldEmailDomain.update({ where: { id }, data: data as never });
const suspend = (id = "d") => () => set(id, { status: "SUSPENDED" });
/** Run `fn` after the nth next read of this kind. */
const afterNth = (n: number, op: string, fn: () => void): void =>
  db.after("coldEmailDomain", op, n === 1 ? fn : () => afterNth(n - 1, op, fn));

const audits = () =>
  db.rows("auditLog").filter((r) => r.action === "COLD_DOMAIN_STATUS_CHANGE");
const changes = () => audits().map((r) => r.metadata);
const change = (from: Status, to: Status, cause: string, id = "d") => ({ domain: `${id}.test`, from, to, cause });

async function request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await realFetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, body: text ? (JSON.parse(text) as Row) : ({} as Row) };
}
const as = (org: string) => ({ "x-org": org });
const operator = { authorization: "Bearer admin-token" };
const patch = (body: Row, id = "d") => request("PATCH", `/admin/domains/${id}`, body, operator);
const VERIFY = {
  customer: (id = "d") => request("POST", `/domains/${id}/verify`, undefined, as("a")),
  operator: (id = "d") => request("POST", `/admin/domains/${id}/verify`, undefined, operator),
};

let events = 0;
/** A bounce or complaint for a send from domain `d`. */
async function penalty(type: "email.bounced" | "email.complained", domainId = "d") {
  const n = ++events;
  seedSender(`snd-${n}`, domainId);
  db.seed("coldSequence", { id: `seq-${n}`, organizationId: "a", totalBounced: 0, totalComplained: 0 });
  db.seed("coldRecipient", { id: `rcpt-${n}`, sequenceId: `seq-${n}`, organizationId: "a", status: "ACTIVE" });
  db.seed("coldSend", { id: `cs-${n}`, sequenceId: `seq-${n}`, recipientId: `rcpt-${n}`, senderId: `snd-${n}`, organizationId: "a", email: "p@p.test", status: "SENT", providerMessageId: `m-${n}`, deliveredAt: null, openedAt: null, clickedAt: null, bouncedAt: null, complainedAt: null });
  const body = JSON.stringify({ type, data: { email_id: `m-${n}`, to: ["p@p.test"], ...(type === "email.bounced" ? { bounce: { type: "Permanent" } } : {}) } });
  const res = await request("POST", "/api/email/webhook/resend", body, svixHeaders(body, { key: EMAIL_KEY, id: `msg_${n}` }));
  expect(res.status).toBe(200);
}

/**
 * The daily job. Unless a test says otherwise, Resend can't be read, so these
 * cases are about the job's own writes; the check is under "the daily check".
 */
const tick = () => {
  resendDomains ??= (call) => (call.startsWith("GET ") ? json({}, 500) : undefined);
  return coldWarmupTick({} as never);
};

// ---------------------------------------------------------------------------
// 7: the penalty
// ---------------------------------------------------------------------------
describe.each([
  ["email.bounced", 2],
  ["email.complained", 10],
] as const)("penalty, %s", (type, points) => {
  it.each(STATUSES.flatMap((s) => [[s, 51], [s, 5]] as const))("%s at score %i", async (status, score) => {
    const until = status === "COOLDOWN" ? ahead(HOUR) : status === "SUSPENDED" ? ahead(2 * HOUR) : null;
    seedDomain("d", { status, reputationScore: score, cooldownUntil: until });

    await penalty(type);

    expect(domain().reputationScore).toBe(Math.max(0, score - points));
    if (status === "WARMING" || status === "ACTIVE" || status === "COOLDOWN") {
      expect(domain().status).toBe("COOLDOWN");
      expect(Math.abs(domain().cooldownUntil.getTime() - ahead(24 * HOUR).getTime())).toBeLessThan(60_000);
      expect(changes()).toEqual(status === "COOLDOWN" ? [] : [change(status, "COOLDOWN", "event")]);
    } else {
      expect(domain()).toMatchObject({ status, cooldownUntil: until });
      expect(changes()).toEqual([]);
    }
  });

  it("a longer cooldown set by the operator stays", async () => {
    const until = ahead(72 * HOUR);
    seedDomain("d", { status: "COOLDOWN", reputationScore: 10, cooldownUntil: until });
    await penalty(type);
    expect(domain().cooldownUntil).toEqual(until);
  });
});

it("a failed audit row doesn't undo the stop of a penalty", async () => {
  seedDomain("d", { reputationScore: 51 });
  db.failOnce("auditLog", "create");
  await penalty("email.complained");
  expect(domain().status).toBe("COOLDOWN");
});

// ---------------------------------------------------------------------------
// 8 and 11: the daily job
// ---------------------------------------------------------------------------
describe("an expired cooldown", () => {
  const expired = { status: "COOLDOWN", cooldownUntil: ago(1000), dailyCapCurrent: 100 };

  it("becomes WARMING when verified, at half the limit", async () => {
    seedDomain("d", expired);
    await tick();
    expect(domain()).toMatchObject({ status: "WARMING", cooldownUntil: null, dailyCapCurrent: 50 });
    expect(changes()).toEqual([change("COOLDOWN", "WARMING", "job")]);
  });

  it.each(Object.keys(YES))("becomes VERIFYING when %s is false", async (flag) => {
    seedDomain("d", { ...expired, [flag]: false });
    await tick();
    expect(domain()).toMatchObject({ status: "VERIFYING", cooldownUntil: null, dailyCapCurrent: 50 });
    expect(changes()).toEqual([change("COOLDOWN", "VERIFYING", "job")]);
  });

  it("stays when the cooldown is extended between the read and the write", async () => {
    seedDomain("d", expired);
    const until = ahead(48 * HOUR);
    afterNth(3, "findMany", () => set("d", { cooldownUntil: until }));
    await tick();
    expect(domain()).toMatchObject({ status: "COOLDOWN", cooldownUntil: until, dailyCapCurrent: 100 });
    expect(changes()).toEqual([]);
  });
});

describe("what an operator saves while the job runs stays", () => {
  const bad = { date: "2026-12-24", ipReputations: [], domainReputation: "BAD" };

  it("a lower cap, during the ramp", async () => {
    seedDomain("d", { status: "WARMING" });
    afterNth(1, "findMany", () => set("d", { dailyCapCurrent: 0 }));
    await tick();
    expect(domain()).toMatchObject({ status: "WARMING", dailyCapCurrent: 0 });
  });

  it("a lower cap, during the restore", async () => {
    seedDomain("d", { status: "COOLDOWN", cooldownUntil: ago(1000) });
    afterNth(3, "findMany", () => set("d", { dailyCapCurrent: 0 }));
    await tick();
    expect(domain()).toMatchObject({ status: "COOLDOWN", dailyCapCurrent: 0 });
  });

  it("a lower cap, during the halving", async () => {
    seedDomain("d");
    h.postmaster.mockImplementation(async () => {
      set("d", { dailyCapCurrent: 0 });
      return { date: "2026-12-24", ipReputations: [], dkimSuccessRatio: 0.5 };
    });
    await tick();
    expect(domain().dailyCapCurrent).toBe(0);
  });

  it("a later end of the cooldown, during the Postmaster request", async () => {
    seedDomain("d");
    const until = ahead(30 * 24 * HOUR);
    h.postmaster.mockImplementation(async () => {
      set("d", { cooldownUntil: until });
      return bad;
    });
    await tick();
    expect(domain().cooldownUntil).toEqual(until);
  });

  it("a later end that was there before the job", async () => {
    const until = ahead(30 * 24 * HOUR);
    seedDomain("d", { cooldownUntil: until });
    h.postmaster.mockResolvedValue(bad);
    await tick();
    expect(domain()).toMatchObject({ status: "COOLDOWN", cooldownUntil: until });
  });

  it("a domain that loses a DNS flag during the restore doesn't become WARMING", async () => {
    seedDomain("d", { status: "COOLDOWN", cooldownUntil: ago(1000) });
    afterNth(3, "findMany", () => set("d", { dkimVerified: false }));
    await tick();
    expect(domain().status).toBe("COOLDOWN");
  });
});

describe("a suspension saved while the job runs stays", () => {
  const unchanged = () => {
    expect(domain()).toMatchObject({ status: "SUSPENDED", dailyCapCurrent: 100, reputationScore: 80 });
    expect(changes()).toEqual([]);
  };
  const seed = (over: Row = {}) => seedDomain("d", { reputationScore: 80, ...over });

  it.each([
    ["ramp", 20],
    ["promotion", 100],
  ])("%s", async (_name, rampPerDay) => {
    seed({ status: "WARMING", warmupRampPerDay: rampPerDay });
    afterNth(1, "findMany", suspend());
    await tick();
    unchanged();
  });

  it("restore", async () => {
    seed({ status: "COOLDOWN", cooldownUntil: ago(1000) });
    afterNth(3, "findMany", suspend());
    await tick();
    unchanged();
  });

  it.each([
    ["cooldown", { domainReputation: "BAD" }],
    ["halve", { dkimSuccessRatio: 0.5 }],
    ["ok", {}],
  ])("Postmaster %s", async (_name, stats) => {
    seed();
    h.postmaster.mockImplementation(async () => {
      suspend()();
      return { date: "2026-12-24", ipReputations: [], ...stats };
    });
    await tick();
    unchanged();
  });

  it("SNDS", async () => {
    seed();
    h.snds.mockImplementation(async () => {
      afterNth(1, "findMany", suspend());
      return [{ filterResult: "RED", trapMessageHits: 1 }];
    });
    await tick();
    expect(h.snds).toHaveBeenCalled();
    unchanged();
  });

  it("and the job leaves an already suspended domain alone", async () => {
    seed({ status: "SUSPENDED", cooldownUntil: ago(1000) });
    h.snds.mockResolvedValue([{ filterResult: "RED", trapMessageHits: 1 }]);
    h.postmaster.mockResolvedValue({ date: "2026-12-24", ipReputations: [], domainReputation: "BAD" });
    await tick();
    unchanged();
  });
});

it("the job doesn't ramp a domain that isn't verified", async () => {
  seedDomain("d", { status: "WARMING", ...NO });
  await tick();
  expect(domain()).toMatchObject({ status: "WARMING", dailyCapCurrent: 100 });
});

describe("CAL-046: the job doesn't overwrite a score saved while it runs", () => {
  const during = (stats: Row) =>
    h.postmaster.mockImplementation(async () => {
      await penalty("email.complained");
      return { date: "2026-12-24", ipReputations: [], ...stats };
    });

  it.each([
    ["ok", {}, 71],
    ["halve", { dkimSuccessRatio: 0.5 }, 65],
    ["cooldown", { domainReputation: "BAD" }, 45],
  ])("Postmaster %s", async (_name, stats, score) => {
    seedDomain("d", { reputationScore: 80 });
    during(stats);
    await tick();
    expect(domain().reputationScore).toBe(score);
  });

  it("SNDS", async () => {
    seedDomain("d", { reputationScore: 80 });
    h.snds.mockImplementation(async () => {
      // After the job has read the caps it will halve.
      afterNth(1, "findMany", () => set("d", { reputationScore: 70 }));
      return [{ filterResult: "RED", trapMessageHits: 1 }];
    });
    await tick();
    expect(domain().reputationScore).toBe(65);
  });

  it.each([
    ["never above 100", {}, 100, 100],
    ["never below 0", { domainReputation: "BAD" }, 10, 0],
  ])("%s", async (_name, stats, from, to) => {
    seedDomain("d", { reputationScore: from });
    h.postmaster.mockResolvedValue({ date: "2026-12-24", ipReputations: [], ...stats });
    await tick();
    expect(domain().reputationScore).toBe(to);
  });
});

// ---------------------------------------------------------------------------
// 9, 10 and 11: the verify routes
// ---------------------------------------------------------------------------
describe.each(["customer", "operator"] as const)("%s verify", (who) => {
  it.each(["COOLDOWN", "SUSPENDED"] as const)("leaves %s and its end time, and records the check", async (status) => {
    const until = ahead(HOUR);
    seedDomain("d", { status, cooldownUntil: until });

    expect((await VERIFY[who]()).status).toBe(200);

    expect(domain()).toMatchObject({ status, cooldownUntil: until, warmupStartedAt: null, ...NO });
    expect(domain().lastVerifiedAt).toBeInstanceOf(Date);
    expect(changes()).toEqual([]);
  });

  it.each(["PENDING_DNS", "VERIFYING", "WARMING", "ACTIVE"] as const)("moves %s on an ID-only reply to VERIFYING", async (status) => {
    seedDomain("d", { status });
    await VERIFY[who]();
    expect(domain().status).toBe("VERIFYING");
    expect(changes()).toEqual(status === "VERIFYING" ? [] : [change(status, "VERIFYING", who)]);
  });

  it("a suspension saved during the Resend call stays, with no audit row", async () => {
    const checked = ago(HOUR);
    seedDomain("d", { status: "PENDING_DNS", lastVerifiedAt: checked });
    resendDomains = () => {
      suspend()();
      return undefined;
    };

    const res = await VERIFY[who]();

    expect(res.body.domain.status).toBe("SUSPENDED");
    expect(domain()).toMatchObject({ status: "SUSPENDED", ...YES });
    expect(domain().lastVerifiedAt).toEqual(checked);
    expect(changes()).toEqual([]);
  });

  it("names who made the change", async () => {
    seedDomain("d", { status: "PENDING_DNS" });
    await VERIFY[who]();
    expect(audits()).toMatchObject([
      {
        actorType: who === "customer" ? "TENANT_USER" : "PLATFORM_USER",
        actorId: who === "customer" ? "user-a" : "cold-email-admin",
        organizationId: "a",
        targetOrganizationId: "a",
        entity: "ColdEmailDomain",
        entityId: "d",
      },
    ]);
  });
});

it("a customer's verify says so if one of our operators pressed it (CAL-276)", async () => {
  seedDomain("d", { status: "PENDING_DNS" });
  await request("POST", "/domains/d/verify", undefined, { ...as("a"), "x-operator": "p" });
  expect(audits()).toMatchObject([{ actorId: "user-a", target: "operator:p", metadata: { byOperator: true, cause: "customer" } }]);
});

// ---------------------------------------------------------------------------
// 12: the operator's Patch
// ---------------------------------------------------------------------------
describe("operator Patch", () => {
  const NEEDS = ["WARMING", "ACTIVE", "COOLDOWN"];

  it.each(STATUSES)("to %s on a verified domain", async (to) => {
    seedDomain("d", { status: "VERIFYING" });
    expect((await patch({ status: to })).status).toBe(200);
    expect(domain().status).toBe(to);
    if (to === "COOLDOWN") expect(domain().cooldownUntil.getTime()).toBeGreaterThan(Date.now() + 23 * HOUR);
    expect(changes()).toEqual(to === "VERIFYING" ? [] : [change("VERIFYING", to, "operator")]);
  });

  it.each(STATUSES)("to %s on a domain that isn't verified", async (to) => {
    seedDomain("d", { status: "VERIFYING", ...NO });
    const before = domain();

    const res = await patch({ status: to, notes: "n" });

    if (NEEDS.includes(to)) {
      expect(res).toMatchObject({ status: 409, body: { error: "domain_not_verified" } });
      expect(domain()).toEqual(before);
      expect(changes()).toEqual([]);
    } else {
      expect(res.status).toBe(200);
      expect(domain()).toMatchObject({ status: to, notes: "n" });
    }
  });

  it.each([
    ["no time", {}, null],
    ["a null time", { cooldownUntil: null }, null],
    ["an old time left on the row", {}, ago(HOUR)],
  ])("a new COOLDOWN with %s gets 24 hours", async (_name, body, stored) => {
    seedDomain("d", { cooldownUntil: stored });
    await patch({ status: "COOLDOWN", ...body });
    expect(domain().cooldownUntil.getTime()).toBeGreaterThan(Date.now() + 23 * HOUR);
  });

  it("cooldownUntil: null on a COOLDOWN gets 24 hours, a given time is kept", async () => {
    seedDomain("d", { status: "COOLDOWN", cooldownUntil: ahead(HOUR) });
    await patch({ cooldownUntil: null });
    expect(domain().cooldownUntil.getTime()).toBeGreaterThan(Date.now() + 23 * HOUR);

    const until = ahead(5 * HOUR);
    await patch({ cooldownUntil: until.toISOString() });
    expect(domain().cooldownUntil).toEqual(until);
  });

  it.each(SENDS)("to %s ends the cooldown", async (to) => {
    seedDomain("d", { status: "COOLDOWN", cooldownUntil: ahead(HOUR) });
    await patch({ status: to });
    expect(domain()).toMatchObject({ status: to, cooldownUntil: null });
  });

  it("a suspension wins against a change made while it was saving", async () => {
    seedDomain("d");
    afterNth(1, "findUnique", () => set("d", { status: "COOLDOWN" }));

    expect((await patch({ status: "SUSPENDED" })).status).toBe(200);

    expect(domain().status).toBe("SUSPENDED");
    expect(changes()).toEqual([change("COOLDOWN", "SUSPENDED", "operator")]);
  });

  it.each(["PENDING_DNS", "VERIFYING", "WARMING", "ACTIVE", "COOLDOWN"])("to %s never lifts a suspension saved meanwhile", async (to) => {
    seedDomain("d", { status: to === "COOLDOWN" ? "ACTIVE" : "COOLDOWN" });
    afterNth(1, "findUnique", suspend());
    expect(await patch({ status: to })).toMatchObject({ status: 409, body: { error: "status_changed" } });
    expect(domain().status).toBe("SUSPENDED");
    expect(changes()).toEqual([]);
  });

  it("without a status is saved after the status changed, and leaves it alone", async () => {
    seedDomain("d");
    afterNth(1, "findUnique", suspend());
    expect((await patch({ notes: "n" })).status).toBe(200);
    expect(domain()).toMatchObject({ status: "SUSPENDED", notes: "n" });
  });

  it("to ACTIVE is refused when a DNS flag is cleared meanwhile", async () => {
    seedDomain("d", { status: "WARMING" });
    afterNth(1, "findUnique", () => set("d", { spfVerified: false }));
    expect((await patch({ status: "ACTIVE" })).status).toBe(409);
    expect(domain().status).toBe("WARMING");
  });

  it("gives up with 409 when the status changes every time", async () => {
    seedDomain("d");
    let n = 0;
    const flip = () => {
      set("d", { status: ++n % 2 ? "COOLDOWN" : "WARMING" });
      db.after("coldEmailDomain", "findUnique", flip);
    };
    db.after("coldEmailDomain", "findUnique", flip);

    expect(await patch({ status: "SUSPENDED" })).toMatchObject({ status: 409, body: { error: "status_changed" } });
    expect(n).toBe(3);
    expect(changes()).toEqual([]);
  });

  it("a missing domain is 404, another error is not", async () => {
    expect((await patch({ status: "SUSPENDED" }, "nope")).status).toBe(404);
    seedDomain("d");
    db.failOnce("coldEmailDomain", "updateMany");
    expect(await patch({ status: "SUSPENDED" })).toMatchObject({ status: 500, body: { error: "internal_error" } });
  });

  it("a failed audit row doesn't undo the stop, and a repeat writes none", async () => {
    seedDomain("d");
    db.failOnce("auditLog", "create");
    expect((await patch({ status: "SUSPENDED" })).status).toBe(200);
    await patch({ status: "SUSPENDED" });
    expect(domain().status).toBe("SUSPENDED");
    expect(changes()).toEqual([]);
  });

  it("a pool domain's audit row names no organisation", async () => {
    seedDomain("d", { organizationId: null });
    await patch({ status: "SUSPENDED" });
    expect(audits()).toMatchObject([{ organizationId: null, targetOrganizationId: null }]);
  });
});

describe("every operator change is audited (CAL-148)", () => {
  const POOL = { actorType: "PLATFORM_USER", actorId: "cold-email-admin", organizationId: null };
  const audit = () => db.rows("auditLog");

  it("a domain's settings: numbers with their old value, notes only named, nothing when nothing changed", async () => {
    seedDomain("d", { organizationId: null });
    const body = { dailyCapTarget: 300, notes: "call Jo on 555" };
    for (let i = 0; i < 2; i++) expect((await patch(body)).status).toBe(200);
    expect(audit()).toMatchObject([
      { ...POOL, action: "COLD_DOMAIN_SETTINGS_CHANGE", entityId: "d", metadata: { domain: "d.test", changes: { dailyCapTarget: { from: 200, to: 300 }, notes: "changed" } } },
    ]);
    expect(JSON.stringify(audit())).not.toContain("Jo");
  });

  it("a new pool domain", async () => {
    resendDomains = (call) => (call === "POST /domains" ? json({ id: "rd-new", records: [] }) : undefined);
    const res = await request("POST", "/admin/domains", { domain: "get-pool.test" }, operator);
    expect(res.status).toBe(201);
    expect(audit()).toMatchObject([{ ...POOL, action: "COLD_DOMAIN_CREATE", entityId: res.body.domain.id, metadata: { domain: "get-pool.test" } }]);
  });

  it("a mailbox made and deleted; a customer's own delete isn't an operator's", async () => {
    seedDomain("d", { organizationId: null });
    const res = await request("POST", "/admin/domains/d/senders", { fromEmail: "jo@d.test", fromName: "Jo" }, operator);
    expect(res.status).toBe(201);
    expect((await request("DELETE", `/admin/senders/${res.body.id}`, undefined, operator)).status).toBe(204);
    expect(audit()).toMatchObject([
      { ...POOL, action: "COLD_SENDER_CREATE", entityId: res.body.id },
      { ...POOL, action: "COLD_SENDER_DELETE", entityId: res.body.id, metadata: { domain: "d.test" } },
    ]);
    expect(JSON.stringify(audit())).not.toContain("jo@");

    seedDomain("own");
    seedSender("box", "own");
    expect((await request("DELETE", "/senders/box", undefined, as("a"))).status).toBe(204);
    expect(audit()).toHaveLength(2);
  });

  it("the end of a cooldown, and never our notes to a customer", async () => {
    seedDomain("d", { status: "COOLDOWN", cooldownUntil: ahead(HOUR) });
    const until = ahead(5 * HOUR).toISOString();
    for (let i = 0; i < 2; i++) expect((await patch({ cooldownUntil: until, notes: `n${i}` })).status).toBe(200);
    expect(audit().map((r) => r.metadata.changes)).toEqual([{ cooldownUntil: { from: expect.any(String), to: until } }]);
  });

  it("no mailbox change without its row", async () => {
    seedDomain("d");
    seedSender("box", "d");
    const before = db.snapshot().coldEmailSender;
    db.failOnce("auditLog", "create");
    const added = await request("POST", "/admin/domains/d/senders", { fromEmail: "jo@d.test", fromName: "Jo" }, operator);
    expect(added).toMatchObject({ status: 500, body: { error: "internal_error" } });
    db.failOnce("auditLog", "create");
    await expect(patchSenderAsOperator("box", { dailyCap: 5 })).rejects.toThrow();
    db.failOnce("auditLog", "create");
    await expect(deleteSender("box", "operator")).rejects.toThrow();
    expect(db.snapshot().coldEmailSender).toEqual(before);
  });

  it("a domain change stays when its row fails", async () => {
    seedDomain("d");
    db.failOnce("auditLog", "create");
    expect((await patch({ dailyCapTarget: 300 })).status).toBe(200);
    expect(domain().dailyCapTarget).toBe(300);
  });

  it("a new domain that can't be stored is taken back at Resend", async () => {
    resendDomains = (call) => (call === "POST /domains" ? json({ id: "rd-new", records: [] }) : undefined);
    db.failOnce("coldEmailDomain", "create");
    expect((await request("POST", "/admin/domains", { domain: "get-pool.test" }, operator)).status).toBe(500);
    expect(resendCalls).toContain("DELETE /domains/rd-new");
    expect(audit()).toEqual([]);
  });

  it("a refused delete leaves no row", async () => {
    seedDomain("d");
    seedSender("box", "d");
    db.seed("coldSend", { id: "sent", organizationId: "a", senderId: "box" });
    expect((await request("DELETE", "/admin/senders/box", undefined, operator)).status).toBe(409);
    expect(audit()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 13: only a verified domain sends
// ---------------------------------------------------------------------------
describe.each(Object.keys(YES))("with %s false", (flag) => {
  it.each(SENDS)("a %s domain gives no sender, not even a sticky one", async (status) => {
    seedDomain("d", { status, [flag]: false });
    seedDomain("pool", { organizationId: null, status, [flag]: false });
    seedSender("own", "d");
    seedSender("shared", "pool");

    for (const preferred of [null, "own", "shared"]) {
      expect(await allocateSender(preferred, "a")).toBeNull();
    }
    expect(await ownsSenderAddress("a", "hi@d.test", { verified: true })).toBe(false);
    expect(await ownsSenderAddress("a", "hi@d.test", { verified: false })).toBe(true);
  });
});

it("a stored sender of another organisation's domain is never used", async () => {
  seedDomain("theirs", { organizationId: "b" });
  seedSender("other", "theirs");
  expect(await allocateSender("other", "a")).toBeNull();
});

// ---------------------------------------------------------------------------
// 14 and 15: isolation and what a customer sees
// ---------------------------------------------------------------------------
describe("customer B", () => {
  const sender = (id: string) => ({ fromEmail: `x@${id}.test`, fromName: "X" });

  it.each(["d", "pool"])("gets 404 on %s, with no Resend request and no write", async (id) => {
    seedDomain("d");
    seedDomain("pool", { organizationId: null });
    const before = db.snapshot();

    expect((await request("GET", `/domains/${id}`, undefined, as("b"))).status).toBe(404);
    expect((await request("POST", `/domains/${id}/verify`, undefined, as("b"))).status).toBe(404);
    expect((await request("POST", `/domains/${id}/senders`, sender(id), as("b"))).status).toBe(404);

    expect(resendCalls).toEqual([]);
    expect(db.snapshot()).toEqual(before);
  });

  it("lists only its own, and A's checks and penalties leave its row alone", async () => {
    seedDomain("d", { reputationScore: 51 });
    seedDomain("mine", { organizationId: "b", reputationScore: 51 });
    seedDomain("pool", { organizationId: null });
    const before = domain("mine");

    expect((await request("GET", "/domains", undefined, as("b"))).body.items.map((r: Row) => r.id)).toEqual(["mine"]);
    await penalty("email.complained");
    await VERIFY.customer();

    expect(domain("mine")).toEqual(before);
  });
});

describe("a customer's responses hold no operator notes and no Resend error text", () => {
  const FAILURES: Array<[string, () => Response]> = [
    ["401", () => json({ message: CANARY, name: CANARY }, 401)],
    ["500", () => json({ message: CANARY }, 500)],
    ["a network error", () => {
      throw new Error(CANARY);
    }],
  ];
  const routes = () => [
    request("GET", "/domains", undefined, as("a")),
    request("GET", "/domains/d", undefined, as("a")),
    request("POST", "/domains/d/verify", undefined, as("a")),
    request("POST", "/domains", { domain: "new-one.test" }, as("a")),
    request("POST", "/domains/d/senders", { fromEmail: "x@d.test", fromName: "X" }, as("a")),
  ];
  const clean = (responses: Array<{ text: string }>) => {
    for (const r of responses) {
      expect(r.text).not.toContain(CANARY);
      expect(r.text).not.toContain('"notes"');
    }
  };

  it("when all is well", async () => {
    seedDomain("d", { notes: CANARY });
    const responses = await Promise.all(routes());
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 201, 201]);
    clean(responses);
  });

  it.each(FAILURES)("on %s", async (_name, fail) => {
    seedDomain("d", { notes: CANARY });
    resendDomains = fail;
    const before = domain();

    const responses = await Promise.all(routes());

    expect(responses.map((r) => r.status)).toEqual([200, 200, 502, 502, 201]);
    expect(responses[2].body.error).toBe("resend_verify_failed");
    expect(responses[3].body.error).toBe("resend_create_failed");
    clean(responses);
    expect(domain()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// 23: a suspended domain closes the pool to its organisation
// ---------------------------------------------------------------------------
describe("a customer with a suspended domain", () => {
  const WINDOW = { sendingDays: [1, 2, 3, 4, 5, 6, 7], sendingStartHour: 0, sendingEndHour: 24, defaultTimezone: "UTC" };
  const BODY = "<p>Hello there, a short note about your business.</p>";

  function seedOrg(org: string) {
    db.seed("plan", { id: `plan-${org}`, maxEmailsPerMonth: null, maxGeminiTokensPerMonth: null });
    db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null });
    db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
  }
  function seedCold(org: string, over: Row = {}) {
    db.seed("coldSequence", { id: `cold-${org}`, organizationId: org, name: "Cold", status: "RUNNING", deletedAt: null, personaFromName: "Ann", totalSent: 0, ...WINDOW });
    db.seed("coldSequenceStep", { id: `step-${org}`, sequenceId: `cold-${org}`, order: 0, waitDays: 0, subjectTemplate: "Quick question", bodyTemplate: BODY, textBodyTemplate: null, useAiOpener: false });
    db.seed("coldRecipient", { id: `rcpt-${org}`, sequenceId: `cold-${org}`, organizationId: org, email: `cold@${org}.prospect.test`, status: "ACTIVE", currentStep: 0, nextSendAt: ago(1000), vars: {}, ...over });
  }
  function seedOutreach(org: string) {
    db.seed("outreachSequence", { id: `out-${org}`, organizationId: org, status: "RUNNING", deletedAt: null, personaFromName: "Ann", totalSent: 0, ...WINDOW });
    db.seed("outreachStep", { id: `ostep-${org}`, sequenceId: `out-${org}`, order: 0, waitDays: 0, kind: "EMAIL", subjectTemplate: "Quick question", bodyTemplate: BODY, textBodyTemplate: null, useAiOpener: false });
    db.seed("outreachRecipient", { id: `orcpt-${org}`, sequenceId: `out-${org}`, organizationId: org, email: `outreach@${org}.prospect.test`, phone: null, status: "ACTIVE", currentStep: 0, nextActionAt: ago(1000), vars: {} });
  }
  const coldJob = (org: string) =>
    coldSendDispatch({ data: { recipientId: `rcpt-${org}`, sequenceId: `cold-${org}`, organizationId: org, stepId: `step-${org}` } } as never);
  const outreach = () => outreachTick({} as never);
  const sentTo = () => mails.map((m) => m.to).flat();
  const nothing = () => {
    expect(sentTo()).toEqual([]);
    expect(billing).toEqual([]);
    for (const m of ["coldSend", "usageRecord"]) expect(db.rows(m)).toEqual([]);
  };

  beforeEach(() => {
    seedOrg("a");
    seedOrg("b");
    seedDomain("stopped", { status: "SUSPENDED" });
    seedDomain("pool", { organizationId: null });
    seedSender("shared", "pool");
  });

  it.each([
    ["a new recipient", {}],
    ["a recipient who had a pool sender", { assignedSenderId: "shared" }],
  ])("cold email waits at the same step: %s", async (_name, over) => {
    seedCold("a", over);

    await coldJob("a");

    nothing();
    const recipient = db.row("coldRecipient", "rcpt-a")!;
    expect(recipient).toMatchObject({ status: "ACTIVE", currentStep: 0 });
    expect(recipient.nextSendAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("outreach email waits at the same step", async () => {
    seedOutreach("a");

    await outreach();

    nothing();
    const recipient = db.row("outreachRecipient", "orcpt-a")!;
    expect(recipient).toMatchObject({ status: "ACTIVE", currentStep: 0 });
    expect(recipient.nextActionAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("customer B still uses the pool", async () => {
    seedCold("b", { assignedSenderId: "shared" });
    seedOutreach("b");

    await coldJob("b");
    await outreach();

    expect(sentTo().sort()).toEqual(["cold@b.prospect.test", "outreach@b.prospect.test"]);
  });

  it.each(["cold", "outreach"])("CAL-149: %s, customer B's emails cost the pool too much: paused, nothing sent", async (kind) => {
    for (const id of ["1", "2", "3"])
      db.seed("coldSend", { id, organizationId: "b", senderId: "shared", status: "COMPLAINED", bouncedAt: null, complainedAt: ago(HOUR) });
    if (kind === "cold") seedCold("b");
    else seedOutreach("b");
    await (kind === "cold" ? coldJob("b") : outreach());

    expect([sentTo(), db.rows("coldSend").length, db.rows("usageRecord")]).toEqual([[], 3, []]);
    const [table, id] = kind === "cold" ? ["coldSequence", "cold-b"] : ["outreachSequence", "out-b"];
    expect(db.row(table, id)!.status).toBe("PAUSED");
    expect(db.rows("auditLog").map((r) => r.action)).toContain("WORK_PAUSED_POOL_CLOSED");
  });

  it("their other verified domain still sends", async () => {
    seedDomain("second");
    seedSender("own", "second");
    seedCold("a", { assignedSenderId: "shared" });
    seedOutreach("a");

    await coldJob("a");
    await outreach();

    expect(mails.map((m) => m.from)).toEqual(["Ann <hi@second.test>", "Ann <hi@second.test>"]);
  });

  it("after the operator lifts it, the waiting email goes out once", async () => {
    seedCold("a");
    await coldJob("a");
    await patch({ status: "VERIFYING" }, "stopped");

    await coldJob("a");
    await coldJob("a");

    expect(sentTo()).toEqual(["cold@a.prospect.test"]);
  });

  it("nothing is sent when the lookup fails", async () => {
    seedCold("a");
    db.failOnce("coldEmailDomain", "findFirst");
    await expect(coldJob("a")).rejects.toThrow("database unavailable");
    nothing();
  });
});

// ---------------------------------------------------------------------------
// 1 to 4: verification
// ---------------------------------------------------------------------------
const record = (kind: string, status: string) => ({ record: kind, name: kind, type: "TXT", ttl: "Auto", value: "v", status });
/** What a read of a domain answers. */
const remote = (status: string, records: unknown[] = []) => json({ object: "domain", id: "rd", name: "x.test", status, records });
/** Each read takes the next answer and the last one repeats. The verify call returns only an ID. */
function reads(...answers: Array<() => Response>) {
  let n = 0;
  resendDomains = (call) =>
    call.startsWith("GET ") ? answers[Math.min(n++, answers.length - 1)]() : undefined;
}
const is = (status: string, records: unknown[] = []) => () => remote(status, records);
const GET = "GET /domains/rd-d";
const POST = "POST /domains/rd-d/verify";

describe.each(["customer", "operator"] as const)("%s verify reads the domain", (who) => {
  it.each(["PENDING_DNS", "VERIFYING"] as const)("%s becomes WARMING when the read after verify says verified", async (status) => {
    seedDomain("d", { status, ...NO });
    const records = [record("SPF", "verified"), record("DKIM", "verified")];
    reads(is("pending"), is("verified", records));

    const res = await VERIFY[who]();

    expect(resendCalls).toEqual([GET, POST, GET]);
    expect(Object.keys(res.body).sort()).toEqual(["dnsRecords", "domain", "outcome"]);
    expect(res.body).toMatchObject({ outcome: "verified", dnsRecords: records, domain: { status: "WARMING" } });
    expect(domain()).toMatchObject({ status: "WARMING", ...YES, dailyCapCurrent: 100 });
    expect(domain().warmupStartedAt).toBeInstanceOf(Date);
    expect(changes()).toEqual([change(status, "WARMING", who)]);
  });

  it("a domain verified again keeps its first start date", async () => {
    const started = ago(48 * HOUR);
    seedDomain("d", { status: "VERIFYING", warmupStartedAt: started });
    reads(is("verified"));
    await VERIFY[who]();
    expect(domain()).toMatchObject({ status: "WARMING", warmupStartedAt: started });
  });

  it("asks for no verification when the domain already reads verified", async () => {
    seedDomain("d", { status: "PENDING_DNS", ...NO });
    reads(is("verified"));
    expect((await VERIFY[who]()).body.outcome).toBe("verified");
    expect(resendCalls).toEqual([GET]);
    expect(domain()).toMatchObject({ status: "WARMING", ...YES });
  });

  it.each(SENDS)("a verified %s domain keeps status, limit and start date, however often pressed", async (status) => {
    const started = ago(48 * HOUR);
    seedDomain("d", { status, warmupStartedAt: started });
    reads(is("verified"));

    for (let i = 0; i < 3; i++) expect((await VERIFY[who]()).body.outcome).toBe("verified");

    expect(resendCalls).toEqual([GET, GET, GET]);
    expect(domain()).toMatchObject({ status, dailyCapCurrent: 100, warmupStartedAt: started, ...YES });
    expect(changes()).toEqual([]);
  });

  it.each(["not_started", "pending", "failed", "partially_verified", "partially_failed", "temporary_failure"])(
    "%s: waiting, and a later press that reads verified makes it WARMING",
    async (answer) => {
      seedDomain("d", { status: "PENDING_DNS", ...NO });
      reads(is(answer));

      expect((await VERIFY[who]()).body.outcome).toBe("waiting");
      expect(domain()).toMatchObject({ status: "VERIFYING", warmupStartedAt: null });
      expect((await VERIFY[who]()).body.outcome).toBe("waiting");
      expect(domain().status).toBe("VERIFYING");

      reads(is("verified"));
      expect((await VERIFY[who]()).body.outcome).toBe("verified");
      expect(domain().status).toBe("WARMING");
      expect(changes()).toEqual([change("PENDING_DNS", "VERIFYING", who), change("VERIFYING", "WARMING", who)]);
    },
  );

  it.each([
    ["both verified", [record("SPF", "verified"), record("DKIM", "verified")], true, true],
    ["one SPF record pending", [record("SPF", "verified"), record("SPF", "pending"), record("DKIM", "verified")], false, true],
    ["no DKIM record", [record("SPF", "verified"), record("Tracking", "verified")], true, false],
  ])("records alone never verify the domain: %s", async (_name, records, spf, dkim) => {
    seedDomain("d", { status: "ACTIVE" });
    reads(is("pending", records));

    expect((await VERIFY[who]()).body.outcome).toBe("waiting");

    expect(domain()).toMatchObject({ status: "VERIFYING", spfVerified: spf, dkimVerified: dkim, dmarcVerified: false });
  });

  it.each([
    ["the first read", [GET]],
    ["the read after verify", [GET, POST, GET]],
  ])("a 404 on %s means the domain is gone", async (_name, calls) => {
    seedDomain("d", { status: "ACTIVE" });
    const gone = () => json({ message: "Domain not found" }, 404);
    if (calls.length === 1) reads(gone);
    else reads(is("pending"), gone);

    const res = await VERIFY[who]();

    expect(res.body).toMatchObject({ outcome: "gone", dnsRecords: [] });
    expect(resendCalls).toEqual(calls);
    expect(domain()).toMatchObject({ status: "VERIFYING", ...NO });
  });

  it.each([
    ["COOLDOWN", "cooldown"],
    ["SUSPENDED", "suspended"],
  ] as const)("a verified %s domain gets the flags only", async (status, outcome) => {
    const until = ahead(HOUR);
    seedDomain("d", { status, cooldownUntil: until, ...NO });
    reads(is("verified"));

    expect((await VERIFY[who]()).body.outcome).toBe(outcome);

    expect(domain()).toMatchObject({ status, cooldownUntil: until, warmupStartedAt: null, ...YES });
    expect(changes()).toEqual([]);
  });

  const BAD: Array<[string, () => Response]> = [
    ["401", () => json({ message: CANARY }, 401)],
    ["403", () => json({ message: CANARY }, 403)],
    ["429", () => json({ message: CANARY }, 429)],
    ["500", () => json({ message: CANARY }, 500)],
    ["a timeout", () => {
      throw new DOMException(CANARY, "TimeoutError");
    }],
    ["a network error", () => {
      throw new TypeError(CANARY);
    }],
  ];
  const UNEXPECTED: Array<[string, () => Response]> = [
    ["a page that isn't JSON", () => new Response(`<html>${CANARY}</html>`)],
    ["an empty answer", () => new Response("")],
    ["no status", () => json({ id: "rd", records: [] })],
    ["no records", () => json({ id: "rd", status: "verified" })],
    ["a list", () => json({ object: "list", data: [] })],
  ];
  const STEPS = [
    ["first read", 1, BAD.concat(UNEXPECTED)],
    ["verify call", 2, BAD.concat([["404", () => json({ message: CANARY }, 404)]])],
    ["second read", 3, BAD.concat(UNEXPECTED)],
  ] as const;

  describe.each(STEPS)("a failure at the %s writes nothing", (_step, at, failures) => {
    it.each(failures)("%s", async (_name, fail) => {
      seedDomain("d", { status: "ACTIVE" });
      const before = domain();
      let n = 0;
      resendDomains = (call) => {
        if (++n === at) return fail();
        return call.startsWith("GET ") ? remote("pending") : undefined;
      };

      const res = await VERIFY[who]();

      expect(res.status).toBe(502);
      expect(res.body).toEqual({ error: "resend_verify_failed", message: expect.any(String) });
      expect(res.text).not.toContain(CANARY);
      expect(resendCalls).toHaveLength(at);
      expect(domain()).toEqual(before);
      expect(changes()).toEqual([]);
    });
  });

  describe.each([
    ["first read", 1],
    ["verify call", 2],
    ["second read", 3],
  ])("a stop saved during the %s stays", (_step, at) => {
    const during = (data: Row, after: string) => {
      let n = 0;
      resendDomains = (call) => {
        if (++n === at) set("d", data);
        return call.startsWith("GET ") ? remote(n === 1 ? "pending" : after) : undefined;
      };
    };

    it.each(["verified", "pending"])("a suspension, then %s", async (after) => {
      seedDomain("d", { status: "VERIFYING" });
      during({ status: "SUSPENDED" }, after);

      const res = await VERIFY[who]();

      expect(res.body).toMatchObject({ outcome: "suspended", domain: { status: "SUSPENDED" } });
      expect(domain()).toMatchObject({ status: "SUSPENDED", warmupStartedAt: null, ...YES });
      expect(changes()).toEqual([]);
    });

    it("a cooldown keeps its end time", async () => {
      const until = ahead(48 * HOUR);
      seedDomain("d", { status: "ACTIVE" });
      during({ status: "COOLDOWN", cooldownUntil: until }, "verified");

      expect((await VERIFY[who]()).body.outcome).toBe("cooldown");

      expect(domain()).toMatchObject({ status: "COOLDOWN", cooldownUntil: until });
    });
  });

  it("answers 500 without details when the database fails", async () => {
    seedDomain("d");
    reads(is("verified"));
    db.failOnce("coldEmailDomain", "updateMany");
    expect(await VERIFY[who]()).toMatchObject({ status: 500, body: { error: "internal_error" } });
  });
});

/** Everything the logger was given, as text. */
function spyLogs() {
  const spies = (["info", "warn", "error"] as const).map((m) => vi.spyOn(logger, m).mockImplementation(() => undefined as never));
  return {
    text: () => JSON.stringify(spies.flatMap((s) => s.mock.calls), (_k, v) => (v instanceof Error ? { ...v, message: v.message } : v)),
    restore: () => spies.forEach((s) => s.mockRestore()),
  };
}

it.each([
  ["customer verify", () => VERIFY.customer()],
  ["operator verify", () => VERIFY.operator()],
  ["the daily check", () => tick()],
])("%s logs a failure without Resend's text", async (_name, run) => {
  seedDomain("d");
  resendDomains = () => json({ message: CANARY, name: CANARY }, 401);
  const logs = spyLogs();
  try {
    await run();
    expect(logs.text()).toContain("access refused");
    expect(logs.text()).not.toContain(CANARY);
  } finally {
    logs.restore();
  }
});

describe.each(["customer", "operator"] as const)("%s verify, a domain with too low a score", (who) => {
  it.each(["PENDING_DNS", "VERIFYING"] as const)("%s at 49 cools down for 24 hours, then warms up at half the limit", async (status) => {
    seedDomain("d", { status, ...NO, reputationScore: 49 });
    reads(is("verified"));

    expect((await VERIFY[who]()).body.outcome).toBe("cooldown");

    expect(domain()).toMatchObject({ status: "COOLDOWN", ...YES });
    expect(Math.abs(domain().cooldownUntil.getTime() - ahead(24 * HOUR).getTime())).toBeLessThan(60_000);
    expect(changes()).toEqual([change(status, "COOLDOWN", who)]);

    set("d", { cooldownUntil: ago(1000) });
    await tick();
    expect(domain()).toMatchObject({ status: "WARMING", dailyCapCurrent: 50 });
  });

  it("50 is enough", async () => {
    seedDomain("d", { status: "VERIFYING", reputationScore: 50 });
    reads(is("verified"));
    expect((await VERIFY[who]()).body.outcome).toBe("verified");
  });

  it("a penalty saved during the read stops the change", async () => {
    seedDomain("d", { status: "VERIFYING", ...NO });
    resendDomains = () => {
      set("d", { reputationScore: 40 });
      return remote("verified");
    };
    expect((await VERIFY[who]()).body.outcome).toBe("waiting");
    expect(domain()).toMatchObject({ status: "VERIFYING", ...NO });
  });

  it("a sending domain with a low score isn't stopped by the check", async () => {
    seedDomain("d", { status: "WARMING", reputationScore: 40 });
    reads(is("verified"));
    expect((await VERIFY[who]()).body.outcome).toBe("verified");
    expect(domain()).toMatchObject({ status: "WARMING", cooldownUntil: null });
  });
});

describe("two reads at once: the one that started last wins", () => {
  it.each(["VERIFYING", "COOLDOWN"] as const)("%s", async (status) => {
    seedDomain("d", { status, ...NO, cooldownUntil: status === "COOLDOWN" ? ago(1000) : null });
    let answerFirst!: (r: Response) => void;
    let started!: () => void;
    const asked = new Promise<void>((r) => (started = r));
    resendDomains = () => {
      started();
      return new Promise<Response>((r) => (answerFirst = r));
    };
    const slow = VERIFY.customer();
    await asked;
    await new Promise((r) => setTimeout(r, 5));
    reads(is("pending"));
    await VERIFY.operator();
    const after = domain();

    answerFirst(remote("verified"));
    await slow;

    expect(domain()).toEqual(after);
    expect(after).toMatchObject({ status, ...NO });
  });
});

describe("limits for one organisation", () => {
  it.each([
    ["verify", "POST", "/domains/d/verify", undefined, 5],
    ["registering", "POST", "/domains", { domain: "x" }, 5],
    ["the detail page", "GET", "/domains/d", undefined, 30],
  ] as const)("%s", async (name, method, path, body, limit) => {
    h.limits = true;
    const org = `limits-${name}`;
    seedDomain("d", { organizationId: org });
    const send = (o: string) => request(method, path, body, as(o));

    for (let i = 0; i < limit; i++) expect((await send(org)).status).not.toBe(429);
    const before = resendCalls.length;
    const refused = await send(org);

    expect(refused).toMatchObject({ status: 429, body: { message: expect.stringMatching(/try again in a minute/) } });
    expect(resendCalls).toHaveLength(before);
    expect((await send(`other-${name}`)).status).not.toBe(429);
  });
});

it.each([
  ["GET", "/admin/domains"],
  ["POST", "/admin/domains"],
  ["PATCH", "/admin/domains/d"],
  ["POST", "/admin/domains/d/verify"],
])("%s %s needs the operator's token", async (method, path) => {
  seedDomain("d");
  const before = domain();
  // The third is as long as the right one.
  for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: "Bearer admin-tokem" }] as Record<string, string>[]) {
    expect([401, 403]).toContain((await request(method, path, method === "GET" ? undefined : {}, headers)).status);
  }
  expect(domain()).toEqual(before);
  expect(resendCalls).toEqual([]);
});

it.each<[string, () => Response, number | undefined]>([
  ["Resend refuses", () => json({ message: CANARY }, 422), 422],
  ["Resend can't be reached", () => {
    throw new Error(CANARY);
  }, undefined],
])("the operator registers or opens a domain and %s: neither answer nor log holds its text", async (_name, answer, status) => {
  seedDomain("d");
  resendDomains = answer;
  const logs = spyLogs();
  try {
    const res = await request("POST", "/admin/domains", { domain: "pool.test" }, operator);
    expect(res).toMatchObject({ status: 502, body: { error: "resend_create_failed" } });
    expect(res.body.status).toBe(status);
    const page = await request("GET", "/admin/domains/d", undefined, operator);
    expect(page).toMatchObject({ status: 200, body: { dnsRecords: null } });
    expect(res.text + page.text + logs.text()).not.toContain(CANARY);
    expect(logs.text()).toContain("register failed");
  } finally {
    logs.restore();
  }
});

it.each(STATUSES)("the answer for %s says verified only with all flags on a sending status", (status) => {
  const row = { id: "d", domain: "d.test", organizationId: "a", status };
  const other = status === "SUSPENDED" ? "suspended" : status === "COOLDOWN" ? "cooldown" : "waiting";
  expect(verifyOutcome({ ...row, ...YES }, false)).toBe(SENDS.includes(status) ? "verified" : other);
  expect(verifyOutcome({ ...row, ...YES, dkimVerified: false }, false)).toBe(other);
  expect(verifyOutcome({ ...row, ...NO }, true)).toBe(other === "waiting" ? "gone" : other);
});

describe("Resend requests for a domain", () => {
  /** Lets a Resend time limit pass after 50 ms, and notes how long it was. */
  function shortLimits() {
    const asked: number[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: []) => {
      if (ms !== 4000 && ms !== 30_000) return real(fn, ms, ...rest);
      asked.push(ms);
      return real(fn, 50);
    }) as typeof setTimeout);
    return { asked, restore: () => spy.mockRestore() };
  }

  it("give up after 4 seconds", async () => {
    const limits = shortLimits();
    seedDomain("d");
    const before = domain();
    // Resend never answers.
    resendDomains = (_call, signal) =>
      new Promise<Response>((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
    try {
      expect((await VERIFY.customer()).status).toBe(502);
      expect(limits.asked).toEqual([4000]);
      expect(domain()).toEqual(before);
    } finally {
      limits.restore();
    }
  });

  it("all three have the short limit, registering a domain has the usual one", async () => {
    const limits = shortLimits();
    const calls: string[] = [];
    resendDomains = (call) => {
      calls.push(call);
      return call.startsWith("GET ") ? remote("pending") : undefined;
    };
    seedDomain("d");

    try {
      await VERIFY.customer();
      await request("POST", "/domains", { domain: "new-one.test" }, as("a"));
      expect(calls).toEqual([GET, POST, GET, "POST /domains"]);
      expect(limits.asked).toEqual([4000, 4000, 4000, 30_000]);
    } finally {
      limits.restore();
    }
  });
});

// ---------------------------------------------------------------------------
// 5 and 6: the daily check
// ---------------------------------------------------------------------------
describe("the daily check", () => {
  const ANSWERS: Record<string, () => Response> = {
    verified: is("verified"),
    pending: is("pending"),
    partially_verified: is("partially_verified"),
    "404": () => json({}, 404),
    "500": () => json({}, 500),
  };
  const seed = (status: Status) =>
    seedDomain("d", { status, cooldownUntil: status === "COOLDOWN" ? ago(1000) : null });

  describe.each(Object.keys(ANSWERS))("Resend answers %s", (answer) => {
    const verified = answer === "verified";
    const unreadable = answer === "500";

    it.each(["VERIFYING", "WARMING", "ACTIVE", "COOLDOWN"] as const)("%s", async (status) => {
      seed(status);
      reads(ANSWERS[answer]);

      await tick();

      expect(resendCalls).toEqual([GET]);
      // A cooldown that is over ends on the stored flags when Resend can't be read.
      const to = unreadable
        ? status === "COOLDOWN" ? "WARMING" : status
        : !verified ? "VERIFYING" : status === "VERIFYING" || status === "COOLDOWN" ? "WARMING" : status;
      expect(domain().status).toBe(to);
      expect(domain()).toMatchObject(unreadable || verified ? YES : NO);
      expect(changes()).toEqual(to === status ? [] : [change(status, to, "job")]);
      // A domain verified today isn't ramped today, and one that lost it isn't ramped.
      const cap = status === "COOLDOWN" ? 50 : status === "WARMING" && to === "WARMING" ? 120 : 100;
      expect(domain().dailyCapCurrent).toBe(cap);
    });

    it.each(["PENDING_DNS", "SUSPENDED"] as const)("%s isn't read", async (status) => {
      seed(status);
      const before = domain();
      reads(ANSWERS[answer]);
      await tick();
      expect(resendCalls).toEqual([]);
      expect(domain()).toEqual(before);
    });
  });

  it("leaves a running cooldown alone, and a domain with no Resend ID", async () => {
    seedDomain("d", { status: "COOLDOWN", cooldownUntil: ahead(HOUR) });
    seedDomain("e", { resendDomainId: null });
    reads(is("pending"));
    await tick();
    expect(resendCalls).toEqual([]);
  });

  it.each([
    ["can't be read", () => reads(is("pending"), () => json({ message: CANARY }, 500), is("pending"))],
    ["answers nonsense", () => reads(is("pending"), () => json({}), is("pending"))],
    ["can't be saved", () => {
      let n = 0;
      resendDomains = () => {
        if (++n === 2) db.failOnce("coldEmailDomain", "updateMany");
        return remote("pending");
      };
    }],
  ])("checks the third domain when the second %s, a second apart", async (_name, arrange) => {
    for (const id of ["d", "e", "f"]) seedDomain(id);
    arrange();

    await tick();

    expect(resendCalls).toEqual([GET, "GET /domains/rd-e", "GET /domains/rd-f"]);
    expect(["d", "e", "f"].map((id) => domain(id).status)).toEqual(["VERIFYING", "ACTIVE", "VERIFYING"]);
    expect(h.sleep.mock.calls).toEqual([[1000], [1000]]);
  });

  describe("a domain that can't be read", () => {
    const DAY = 24 * HOUR;
    it.each([
      ["six days ago", () => ago(6 * DAY), false],
      ["over seven days ago", () => ago(7 * DAY + HOUR), true],
      ["never", () => null, true],
    ])("last read %s", async (_name, at, stops) => {
      for (const [id, status] of [["d", "ACTIVE"], ["e", "WARMING"], ["f", "COOLDOWN"]] as const) {
        seedDomain(id, { status, lastVerifiedAt: at(), cooldownUntil: status === "COOLDOWN" ? ago(1000) : null });
      }
      await tick();
      const [a, w, c] = ["d", "e", "f"].map((id) => domain(id));
      expect([a.status, w.status, c.status]).toEqual(stops ? ["VERIFYING", "VERIFYING", "VERIFYING"] : ["ACTIVE", "WARMING", "WARMING"]);
      for (const d of [a, w, c]) expect(d).toMatchObject(stops ? NO : YES);

      reads(is("verified"));
      await tick();
      expect(domain("d").status).toBe(stops ? "WARMING" : "ACTIVE");
    });

    it("keeps what a press on Verify stored meanwhile", async () => {
      seedDomain("d", { lastVerifiedAt: ago(8 * DAY) });
      resendDomains = () => {
        set("d", { lastVerifiedAt: new Date() });
        return json({}, 500);
      };
      await tick();
      expect(domain()).toMatchObject({ status: "ACTIVE", ...YES });
    });

    it("doesn't stop the job when that can't be saved", async () => {
      for (const id of ["d", "e"]) seedDomain(id, { lastVerifiedAt: null });
      db.failOnce("coldEmailDomain", "updateMany");
      await tick();
      expect(["d", "e"].map((id) => domain(id).status)).toEqual(["ACTIVE", "VERIFYING"]);
    });
  });

  it.each([
    [1, 3, 0],
    [1, 2, 0],
    [2, 3, 1],
    [1, 1, 1],
    [0, 0, 0],
  ])("%i of %i reads failed: %i error reported", async (failed, total, reports) => {
    for (let i = 0; i < total; i++) seedDomain(`d${i}`);
    let n = 0;
    resendDomains = () => (n++ < failed ? json({ message: CANARY }, 500) : remote("verified"));
    await tick();
    expect(h.reportError).toHaveBeenCalledTimes(reports);
    expect(String(h.reportError.mock.calls)).not.toContain(CANARY);
  });

  it("a cooldown that ends while the checks run waits, and isn't restored unread", async () => {
    seedDomain("d");
    seedDomain("e", { status: "COOLDOWN", cooldownUntil: ahead(HOUR) });
    resendDomains = async () => {
      await new Promise((r) => setTimeout(r, 5));
      set("e", { cooldownUntil: new Date() });
      return remote("verified");
    };

    await tick();

    expect(resendCalls).toEqual([GET]);
    expect(domain("e").status).toBe("COOLDOWN");
  });

  it.each(["verified", "pending"])("a suspension saved during the read stays, then %s", async (answer) => {
    seedDomain("d", { status: "VERIFYING", ...NO });
    resendDomains = () => {
      suspend()();
      return remote(answer);
    };
    await tick();
    expect(domain()).toMatchObject({ status: "SUSPENDED", dailyCapCurrent: 100, ...NO });
    expect(changes()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// One place writes the status
// ---------------------------------------------------------------------------
it("no other source file sets a domain's status after it is created", () => {
  const src = join(__dirname, "..");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.startsWith("__tests__"));
  const writers = files.filter((f) => {
    const text = readFileSync(join(src, f), "utf8");
    // Each write with its arguments, up to the end of the statement.
    const writes = text.match(/coldEmailDomain\s*\.\s*(update|updateMany|upsert)\(\{[\s\S]*?\}\);/g) ?? [];
    return writes.some((w) => /\bstatus\b|\.\.\.body\b/.test(w.slice(Math.max(0, w.indexOf("data:")))));
  });
  expect(writers.map((f) => relative(src, join(src, f))).sort()).toEqual(["lib/coldSendEvents.ts", "lib/domainStatus.ts"]);
});

// ---------------------------------------------------------------------------
// CAL-149: one customer's bounces and complaints in the shared pool
// ---------------------------------------------------------------------------
describe("the shared pool", () => {
  /** An earlier outcome of a pool email of this customer. */
  const earlier = (field: "bouncedAt" | "complainedAt", n: number, over: Row = {}) => {
    for (let i = 0; i < n; i++)
      db.seed("coldSend", { id: `old-${++events}`, organizationId: "a", senderId: "shared", status: "CLICKED", bouncedAt: null, complainedAt: null, [field]: ago(HOUR), ...over });
  };
  beforeEach(() => {
    seedDomain("pool", { organizationId: null });
    seedSender("shared", "pool");
  });

  it("one customer's complaints don't stop it for everybody", async () => {
    for (let i = 0; i < 8; i++) await penalty("email.complained", "pool");
    expect(domain("pool")).toMatchObject({ status: "ACTIVE", reputationScore: 70 });
    expect(await allocateSender(null, "a")).toBeNull();
    expect(await allocateSender("shared", "a")).toBeNull();
    expect((await allocateSender(null, "b"))?.domain.id).toBe("pool");
  });

  it("events arriving together count each other: the domain is locked before the count", async () => {
    db.after("coldEmailDomain", "update", () => earlier("complainedAt", 3));
    await penalty("email.complained", "pool");
    expect(domain("pool").reputationScore).toBe(100);
  });

  it.each([
    ["no data", null, 62],
    ["ok", { ipReputations: [] }, 62],
    ["a problem", { ipReputations: [], dkimSuccessRatio: 0.5 }, 55],
  ])("it recovers day by day: Postmaster %s", async (_what, stats, score) => {
    set("pool", { reputationScore: 60 });
    seedDomain("mine", { reputationScore: 60 });
    h.postmaster.mockResolvedValue(stats && { date: "2026-12-24", ...stats });
    await tick();
    expect(domain("pool").reputationScore).toBe(score);
    expect(domain("mine").reputationScore).toBe(!stats ? 60 : score === 62 ? 61 : 55);
  });

  it("another customer's complaint still counts", async () => {
    earlier("complainedAt", 3, { organizationId: "b" });
    await penalty("email.complained", "pool");
    expect(domain("pool").reputationScore).toBe(90);
  });

  it.each([
    ["3 complaints", "complainedAt", 3, {}, true],
    ["2 complaints", "complainedAt", 2, {}, false],
    ["15 bounces", "bouncedAt", 15, {}, true],
    ["14 bounces", "bouncedAt", 14, {}, false],
    ["31 days ago", "complainedAt", 3, { complainedAt: ago(31 * 24 * HOUR) }, false],
    ["from their own domain", "complainedAt", 3, { senderId: "own" }, false],
  ] as const)("%s", async (_what, field, n, over, closed) => {
    seedDomain("mine", { status: "COOLDOWN", cooldownUntil: ahead(HOUR) });
    seedSender("own", "mine");
    earlier(field, n, over);
    expect((await allocateSender(null, "a")) === null).toBe(closed);
  });

  it("a customer's own domain still takes every penalty", async () => {
    earlier("complainedAt", 3);
    seedDomain("mine");
    await penalty("email.complained", "mine");
    expect(domain("mine").reputationScore).toBe(90);
    seedSender("own", "mine");
    expect((await allocateSender(null, "a"))?.domain.id).toBe("mine");
  });

  it.each([
    ["no domain of their own", null, true],
    ["their own is cooling down", { status: "COOLDOWN" }, false],
    ["their own is at its daily cap", { dailyCapCurrent: 0 }, false],
    ["their own isn't set up", { status: "PENDING_DNS" }, true],
  ])("the sequence is paused only if nothing is left to wait for: %s", async (_what, own, paused) => {
    earlier("complainedAt", 3);
    if (own) {
      seedDomain("mine", own);
      seedSender("own", "mine");
    }
    expect(await nothingLeftToSendFrom("a")).toBe(paused);
    expect(await nothingLeftToSendFrom("b")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// CAL-150: a mailbox that has sent stays
// ---------------------------------------------------------------------------
describe("deleting a mailbox", () => {
  const remove = {
    customer: () => request("DELETE", "/senders/box", undefined, as("a")),
    operator: () => request("DELETE", "/admin/senders/box", undefined, operator),
  };
  beforeEach(() => {
    seedDomain("d");
    seedSender("box", "d");
  });

  it.each(["customer", "operator"] as const)("%s: only one that never sent", async (who) => {
    db.seed("coldSend", { id: "sent", organizationId: "a", senderId: "box" });
    const res = await remove[who]();
    expect([res.status, res.body.error]).toEqual([409, "sender_has_sent"]);
    expect(db.row("coldEmailSender", "box")).toBeDefined();

    seedSender("new", "d");
    const path = who === "customer" ? "/senders/new" : "/admin/senders/new";
    const headers = who === "customer" ? as("a") : operator;
    expect((await request("DELETE", path, undefined, headers)).status).toBe(204);
    expect((await request("DELETE", path, undefined, headers)).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// CAL-151: a mailbox paused by an operator
// ---------------------------------------------------------------------------
describe("pausing a mailbox", () => {
  const own = (body: Row) => request("PATCH", "/senders/box", body, as("a"));
  const admin = (body: Row) => request("PATCH", "/admin/senders/box", body, operator);
  const status = () => db.row("coldEmailSender", "box")!.status;
  beforeEach(() => {
    seedDomain("d");
    seedSender("box", "d");
  });

  it.each([["active", "ACTIVE"], ["already paused by the customer", "PAUSED"]])("by an operator (%s): the customer can't switch it on or delete it", async (_what, before) => {
    await own({ status: before });
    expect((await admin({ status: "PAUSED" })).status).toBe(200);
    for (const res of [await own({ status: "ACTIVE", dailyCap: 7 }), await request("DELETE", "/senders/box", undefined, as("a"))])
      expect([res.status, res.body.error]).toEqual([409, "sender_paused_by_callora"]);
    expect(db.row("coldEmailSender", "box")).toMatchObject({ status: "PAUSED", dailyCap: 100 });

    // Other changes, and pausing it themselves, are fine and don't lift it.
    expect((await own({ fromName: "New" })).status).toBe(200);
    expect((await own({ status: "PAUSED" })).status).toBe(200);
    expect((await own({ status: "ACTIVE" })).status).toBe(409);
  });

  it("after the operator switches it on, the customer decides again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await admin({ status: "PAUSED" });
      vi.setSystemTime(Date.now() + 1000);
      await admin({ status: "ACTIVE" });
    } finally {
      vi.useRealTimers();
    }
    for (const to of ["PAUSED", "ACTIVE"]) {
      expect((await own({ status: to })).status).toBe(200);
      expect(status()).toBe(to);
    }
  });

  it("the lock comes before anything is read or written", async () => {
    const steps: string[] = [];
    db.onRaw((sql) => { steps.push(/FOR UPDATE/.test(sql) ? "lock" : sql); return []; });
    db.after("auditLog", "findFirst", () => void steps.push("read"));
    db.after("coldEmailSender", "update", () => void steps.push("write"));
    await own({ status: "ACTIVE" });
    expect(steps).toEqual(["lock", "read", "write"]);
  });

  it("no pause without its record", async () => {
    db.failOnce("auditLog", "create");
    await expect(patchSenderAsOperator("box", { status: "PAUSED" })).rejects.toThrow();
    expect(status()).toBe("ACTIVE");
  });

  it("the operator's change is audited for the customer; one of another field isn't a pause", async () => {
    await admin({ dailyCap: 5, signatureHtml: "<p>private</p>" });
    await admin({ dailyCap: 5 });
    await admin({ status: "PAUSED" });
    expect(db.rows("auditLog")).toMatchObject([
      { actorType: "PLATFORM_USER", organizationId: "a", entityId: "box", action: "COLD_SENDER_SETTINGS_CHANGE", metadata: { changes: { dailyCap: { from: 100, to: 5 }, signatureHtml: "changed" } } },
      { actorType: "PLATFORM_USER", organizationId: "a", entityId: "box", action: "COLD_SENDER_PAUSED_BY_OPERATOR", metadata: { from: "ACTIVE", to: "PAUSED" } },
    ]);
    expect((await request("PATCH", "/admin/senders/none", { status: "PAUSED" }, operator)).status).toBe(404);
  });
});
