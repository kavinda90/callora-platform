/**
 * CAL-169 — marketing campaigns are never mailed twice: the real worker, routes,
 * timer, claims and quota on a fake database. Resend and the queue are fakes.
 * Kill and restart are checked on Postgres.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { prisma } from "@callora/shared";
import { emailCampaignDispatch } from "../workers/emailCampaignWorker.js";
import { emailSweep } from "../workers/emailSweep.js";
import router from "../routes/emailMarketing.js";
import compliance from "../routes/emailCompliance.js";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  process.env.COLD_EMAIL_REPLY_DOMAIN = "reply.callora-test.example";
  return {
    batch: vi.fn(),
    cap: vi.fn(),
    release: vi.fn(async (_org: string, _cap: unknown, _emails: number) => undefined),
    add: vi.fn(),
    getJobs: vi.fn(),
    reportError: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    stopping: { aborted: false },
    automations: false,
    triggered: vi.fn(),
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    isOrgBlocked: quota.isOrgBlocked,
    QuotaExceededError: quota.QuotaExceededError,
    reportError: h.reportError,
    logger: h.log,
    stopping: h.stopping,
  };
});
vi.mock("../lib/resendClient.js", () => ({
  sendResendBatch: h.batch,
  sendResendEmail: vi.fn(),
  isResendBusy: (err: { busy?: boolean }) => err?.busy === true,
  ResendError: class extends Error {
    static [Symbol.hasInstance](err: unknown) {
      return (err as Error | null)?.name === "ResendError";
    }
  },
}));
vi.mock("../lib/coldEmailBilling.js", () => ({ COLD_EMAIL_COST_CENTS: 1, assertColdEmailSpendCap: h.cap, releaseColdEmailSpend: h.release }));
vi.mock("../lib/marketingSwitches.js", () => ({
  EMAIL_CAMPAIGNS_ENABLED: true,
  get EMAIL_AUTOMATIONS_ENABLED() {
    return h.automations;
  },
}));
// No run is made without an address, so the trigger itself is watched.
vi.mock("../routes/emailMarketing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../routes/emailMarketing.js")>();
  h.triggered.mockImplementation(actual.enqueueAutomationRun);
  return { ...actual, enqueueAutomationRun: h.triggered };
});
vi.mock("../lib/queue.js", () => ({
  emailCampaignQueue: { add: h.add, getJobs: h.getJobs },
  emailAutomationQueue: { add: vi.fn() },
}));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: req.headers["x-org"], role: "ADMIN" };
    next();
  },
}));
vi.mock("../middleware/orgRateLimit.js", () => ({
  orgRateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../middleware/campaignsUnavailable.js", () => ({
  campaignsUnavailable: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

type Row = Record<string, any>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  snapshot(): Record<string, Row[]>;
  failOnce(model: string, op: string, error?: Error): void;
  after(model: string, op: string, fn: () => void): void;
  onRaw(fn: (sql: string, values: unknown[]) => unknown): void;
};

const OLD = () => new Date(Date.now() - 5 * 60_000);
const address = (n: number) => `p${String(n).padStart(4, "0")}@prospect.test`;
const keyOf = (to: string, campaign = "c") => `marketing:${campaign}:${createHash("sha256").update(to).digest("hex")}`;

function seedOrg(org: string, limit: number | null = null) {
  db.seed("plan", { id: `plan-${org}`, maxEmailsPerMonth: limit });
  db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null });
  db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
}
function seedCampaign(people = 2, over: Row = {}) {
  db.seed("coldEmailDomain", { id: "dom", organizationId: "a", domain: "a.test", status: "ACTIVE", spfVerified: true, dkimVerified: true, dmarcVerified: true });
  db.seed("emailCampaign", {
    id: "c", organizationId: "a", status: "SENDING", deletedAt: null, scheduledAt: null, fromName: "Ann", fromEmail: "ann@a.test",
    replyTo: null, subject: "Hi {{firstName}}", htmlBody: "<p>News</p>", totalSent: 0, totalUnsubscribed: 0, totalRecipients: people, updatedAt: OLD(), ...over,
  });
  db.seed("emailRecipientList", { id: "list", organizationId: "a", deletedAt: null });
  db.seed("emailCampaignList", { campaignId: "c", listId: "list" });
  for (let n = 1; n <= people; n++) {
    db.seed("emailRecipientListMember", { id: `m${n}`, listId: "list", email: address(n), unsubscribedAt: null });
  }
}

const RUN = () => Date.now();
function job(data: Row = {}) {
  const made = {
    data: { campaignId: "c", organizationId: "a", run: RUN(), ...data } as Row,
    moveToDelayed: vi.fn(async (_at: number, _token?: string) => undefined),
    updateData: vi.fn(async (next: Row) => void (made.data = next)),
  };
  return made;
}
const dispatch = (data: Row = {}) => emailCampaignDispatch(job(data) as never);
/** As BullMQ does: a job that was put back runs again. */
async function dispatchToTheEnd(data: Row = {}): Promise<void> {
  const same = job(data);
  for (let tries = 0; tries < 20; tries++) {
    try {
      return await emailCampaignDispatch(same as never);
    } catch (err) {
      if ((err as Error).name !== "DelayedError") throw err;
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  throw new Error("still put back");
}

const campaign = () => db.row("emailCampaign", "c")!;
const sends = () => db.rows("emailSend");
const attempts = () => db.rows("contactAttempt");
const units = () => db.rows("usageRecord").reduce((n, r) => n + r.emailsSent, 0);
const mailed = (): string[] => h.batch.mock.calls.flatMap((c) => c[0].map((m: Row) => m.to));
const audits = () => db.rows("auditLog").map((r) => r.action);
const resendError = (status: number) => Object.assign(new Error(`private text about ${address(1)}`), { name: "ResendError", status });
let ids = 0;

let server: Server;
let base = "";
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(router);
  app.use("/api/email", compliance);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
async function api(method: string, path: string, body?: unknown, org = "a") {
  const res = await fetch(base + path, {
    method,
    headers: { "x-org": org, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Row };
}

const CAP = { ok: true, reservedAt: new Date() };
/** Reserved and not given back. */
const spent = () =>
  h.cap.mock.calls.reduce((n, c) => n + c[1], 0) - h.release.mock.calls.reduce((n, c) => n + c[2], 0);

beforeEach(() => {
  h.cap.mockReset().mockResolvedValue(CAP);
  h.release.mockClear();
  db.reset();
  db.onRaw((sql, values) => {
    if (!sql.includes('FROM "Contact"')) return [];
    const [organizationId, emails] = values as [string, string[]];
    return prisma.contact.findMany({ where: { organizationId, email: { in: emails } } });
  });
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  h.stopping.aborted = false;
  h.automations = false;
  h.triggered.mockClear();
  h.batch.mockImplementation(async (mails: unknown[]) => mails.map(() => `re-${++ids}`));
  h.add.mockResolvedValue(undefined);
  h.getJobs.mockResolvedValue([]);
  seedOrg("a");
});

/** Resend refuses every batch with one of these in it. */
function refuse(bad: Set<string>, status = 422) {
  h.batch.mockImplementation(async (mails: Row[]) => {
    if (mails.some((m) => bad.has(m.to))) throw resendError(status);
    return mails.map(() => `re-${++ids}`);
  });
}

describe("one bad address (CAL-190)", () => {
  const got = () => sends().filter((s) => s.status === "SENT").map((s) => s.email);

  it.each([400, 422])("a %i: found, and only that person gets nothing", async (status) => {
    seedCampaign(250);
    const bad = [address(1), address(137)];
    refuse(new Set(bad), status);
    await dispatch();
    expect(campaign()).toMatchObject({ status: "SENT", totalSent: 248 });
    expect(sends().filter((s) => s.status === "FAILED").map((s) => [s.email, s.errorMessage])).toEqual(
      bad.map((email) => [email, `resend_${status}`]),
    );
    expect(units()).toBe(248);
    expect(got()).toHaveLength(248);
    expect(h.batch.mock.calls.length).toBeLessThan(35);
    // Nobody was in two requests that were accepted.
    expect(new Set(sends().map((s) => s.providerMessageId).filter(Boolean)).size).toBe(248);
  });

  it("a shutdown during a refusal: nobody is refused for good, and no try is used", async () => {
    seedCampaign(100);
    h.batch.mockImplementationOnce(async () => {
      h.stopping.aborted = true;
      throw resendError(422);
    });
    const queued = job();
    await expect(emailCampaignDispatch(queued as never)).rejects.toMatchObject({ name: "DelayedError" });
    expect([sends(), units(), h.batch.mock.calls.length]).toEqual([[], 0, 1]);

    h.stopping.aborted = false;
    refuse(new Set([address(7)]));
    await dispatchToTheEnd({ run: queued.data.run });
    expect([campaign().status, got().length]).toEqual(["SENT", 99]);
  });

  it("a slow Resend: the parts left after 30 seconds wait for another try, below the claim's expiry", async () => {
    seedCampaign(100);
    let clock = 0;
    const spy = vi.spyOn(performance, "now").mockImplementation(() => clock);
    const starts: number[] = [];
    h.batch.mockImplementation(async (mails: Row[]) => {
      starts.push(clock);
      clock += 20_000;
      if (mails.some((m) => m.to === address(1))) throw resendError(422);
      return mails.map(() => `re-${++ids}`);
    });
    await dispatch().catch(() => undefined);
    spy.mockRestore();
    expect(Math.max(...starts)).toBeLessThan(30_000);
    expect(sends().every((s) => s.status !== "FAILED" && s.status !== "UNKNOWN")).toBe(true);
    expect(campaign().status).toBe("SENDING");
  });

  it("many bad addresses: other campaigns get a turn after about 60 requests", async () => {
    seedCampaign(1_000);
    const bad = new Set(Array.from({ length: 20 }, (_, i) => address(i * 50 + 3)));
    refuse(bad);
    const queued = job();
    await expect(emailCampaignDispatch(queued as never)).rejects.toMatchObject({ name: "DelayedError" });
    expect(h.batch.mock.calls.length).toBeGreaterThanOrEqual(60);
    expect(h.batch.mock.calls.length).toBeLessThan(95);
    expect(queued.data.next.after).toBeTruthy();
  });

  it("a campaign refused for everybody: a few requests, then paused", async () => {
    seedCampaign(500);
    refuse(new Set(Array.from({ length: 500 }, (_, i) => address(i + 1))));
    await dispatch();
    expect(campaign().status).toBe("PAUSED");
    expect(h.batch).toHaveBeenCalledTimes(30);
    expect(units()).toBe(0);
  });

  it("a later run mails new people first, then those refused earlier", async () => {
    seedCampaign(300);
    const first = new Set(Array.from({ length: 200 }, (_, i) => address(i + 1)));
    refuse(first);
    await dispatch();
    expect([campaign().status, got().length]).toEqual(["PAUSED", 0]);

    h.batch.mockClear();
    await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "SENDING" } });
    await dispatch({ run: Date.now() + 1000 });
    expect(h.batch.mock.calls[0][0].map((m: Row) => m.to)).toEqual(
      Array.from({ length: 100 }, (_, i) => address(i + 201)),
    );
    expect([campaign().status, got().length]).toEqual(["PAUSED", 100]);

    refuse(new Set());
    await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "SENDING" } });
    await dispatchToTheEnd({ run: Date.now() + 2000 });
    expect([campaign().status, new Set(got()).size, sends().length]).toEqual(["SENT", 300, 300]);
  });

  it.each([
    ["no answer to a part", 500, "UNKNOWN", 50],
    ["our key refused for a part", 401, null, 50],
  ])("%s: the parts not yet asked again wait, and nobody is mailed twice", async (_what, status, left, before) => {
    seedCampaign(100);
    const ok = async (mails: unknown[]) => mails.map(() => `re-${++ids}`);
    h.batch
      .mockRejectedValueOnce(resendError(422))
      .mockImplementationOnce(ok)
      .mockRejectedValueOnce(resendError(status));
    const queued = job();
    await emailCampaignDispatch(queued as never).catch(() => undefined);
    expect(got()).toHaveLength(before);
    expect(sends().filter((s) => s.status !== "SENT").every((s) => s.status === left)).toBe(true);
    await dispatchToTheEnd({ run: queued.data.run });
    const all = h.batch.mock.calls.slice(3).flatMap((c) => c[0].map((m: Row) => m.to));
    expect(all.some((to: string) => Number(to.slice(1, 5)) <= 50)).toBe(false);
    expect(all).toHaveLength(left ? 0 : 50);
    expect(campaign().status).toBe("SENT");
  });
});

describe("unsubscribing (CAL-127)", () => {
  const links = (mail: Row) => ({
    footer: /href="([^"]+\/api\/email\/unsubscribe\?t=[^"]+)"/.exec(mail.html)?.[1],
    header: /^<(.+)>$/.exec(mail.headers["List-Unsubscribe"])?.[1],
    post: mail.headers["List-Unsubscribe-Post"],
  });
  const open = (link: string) => fetch(base + new URL(link).pathname + new URL(link).search, { method: "POST" });

  it("every email has its own link, in the text and as a one-click header", async () => {
    seedCampaign(3);
    await dispatchToTheEnd();
    const all = h.batch.mock.calls[0][0].map(links);
    for (const l of all) expect(l).toEqual({ footer: l.header, header: expect.stringContaining("?t="), post: "List-Unsubscribe=One-Click" });
    expect(new Set(all.map((l: Row) => l.footer)).size).toBe(3);
  });

  it.each(["<!-- draft", "<style>p{", "<title>News", "<textarea>"])("the customer's HTML leaves %s open: closed before the link", async (htmlBody) => {
    seedCampaign(1, { htmlBody });
    await dispatchToTheEnd();
    const { html } = h.batch.mock.calls[0][0][0];
    expect(html.startsWith(`${htmlBody}\n<!-- --></style></title></textarea><div`)).toBe(true);
  });

  it("the link stops that customer's email to that person, and counts once", async () => {
    seedCampaign(2);
    await dispatchToTheEnd();
    const link = links(h.batch.mock.calls[0][0].find((m: Row) => m.to === address(1))).footer!;
    const answers = await Promise.all([open(link), open(link)]);
    expect(answers.map((r) => r.status)).toEqual([204, 204]);
    expect(db.rows("emailSuppression").map((r) => [r.email, r.organizationId, r.reason])).toEqual([[address(1), "a", "UNSUBSCRIBED"]]);
    expect(sends().map((s) => [s.email, s.status])).toEqual([[address(1), "UNSUBSCRIBED"], [address(2), "SENT"]]);
    expect(campaign().totalUnsubscribed).toBe(1);

    db.seed("emailCampaign", { ...campaign(), id: "c2", status: "SENDING" });
    db.seed("emailCampaignList", { campaignId: "c2", listId: "list" });
    h.batch.mockClear();
    await dispatchToTheEnd({ campaignId: "c2" });
    expect(mailed()).toEqual([address(2)]);
  });

  it("no signing key: nothing is claimed or sent", async () => {
    seedCampaign(1);
    const secret = process.env.NEXTAUTH_SECRET;
    delete process.env.NEXTAUTH_SECRET;
    try {
      await expect(dispatch()).rejects.toThrow("not configured");
    } finally {
      process.env.NEXTAUTH_SECRET = secret;
    }
    expect([attempts().length, mailed().length, h.cap.mock.calls.length]).toEqual([0, 0, 0]);
  });
});

describe("the spend cap (CAL-128)", () => {
  it("each chunk is reserved before its claim, and stays reserved when it is sent", async () => {
    seedCampaign(130);
    h.cap.mockImplementation(async () => {
      expect(attempts().filter((a) => a.state === "CLAIMED")).toEqual([]);
      return CAP;
    });
    await dispatchToTheEnd();
    expect(h.cap.mock.calls).toEqual([["a", 100], ["a", 30]]);
    expect([mailed().length, spent()]).toEqual([130, 130]);
  });

  it.each(["daily", "monthly"])("used up (%s): paused with an audit row, nothing claimed; resumed, only the rest", async (scope) => {
    seedCampaign(130);
    h.cap.mockResolvedValueOnce(CAP).mockResolvedValueOnce({ ok: false, scope });
    await dispatchToTheEnd();
    expect([campaign().status, mailed().length, units()]).toEqual(["PAUSED", 100, 100]);
    expect(audits()).toContain("WORK_PAUSED_SPEND_CAP");
    await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "SENDING" } });
    await dispatchToTheEnd();
    expect([campaign().status, mailed().length, new Set(mailed()).size]).toEqual(["SENT", 130, 130]);
  });

  it("can't be checked: nothing claimed or sent, and the job is tried again", async () => {
    seedCampaign(2);
    h.cap.mockRejectedValueOnce(new Error("billing is down"));
    await expect(dispatch()).rejects.toThrow("try later");
    expect([campaign().status, mailed().length, attempts().length, h.release.mock.calls.length]).toEqual(["SENDING", 0, 0, 0]);
    await dispatchToTheEnd();
    expect(mailed()).toHaveLength(2);
  });

  /** Billing with this much left of the day and of the month. */
  const capWith = (day: number, month = 1e6) => {
    const left = { daily: day, monthly: month };
    h.cap.mockImplementation(async (_org: string, emails: number) => {
      for (const scope of ["daily", "monthly"] as const) {
        if (emails > left[scope]) return { ok: false, scope, capCents: 1000 + left[scope], currentCents: 1000 };
      }
      left.daily -= emails;
      left.monthly -= emails;
      return CAP;
    });
  };

  it.each([
    ["the day", 50, 1e6, 50],
    ["the month", 1e6, 50, 50],
    ["both", 80, 50, 50],
    ["a full chunk and a bit", 110, 1e6, 110],
  ])("less room than a chunk (%s): sends what fits, then pauses; the rest later", async (_what, day, month, fits) => {
    seedCampaign(130);
    capWith(day, month);
    await dispatchToTheEnd();
    expect([campaign().status, mailed().length]).toEqual(["PAUSED", fits]);
    capWith(1000);
    await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "SENDING" } });
    await dispatchToTheEnd();
    expect([campaign().status, mailed().length, new Set(mailed()).size]).toEqual(["SENT", 130, 130]);
  });

  const optOut = (n: number) => db.seed("emailSuppression", { email: address(n), organizationId: n % 2 ? "a" : null, reason: "UNSUBSCRIBED" });

  it("people who opted out need no room", async () => {
    seedCampaign(100);
    for (let n = 1; n <= 90; n++) optOut(n);
    capWith(10);
    await dispatchToTheEnd();
    expect([campaign().status, mailed().length]).toEqual(["SENT", 10]);
  });

  it("only people left who opted out: SENT, also without room", async () => {
    seedCampaign(3);
    for (let n = 1; n <= 3; n++) optOut(n);
    capWith(0);
    await dispatchToTheEnd();
    expect([campaign().status, mailed().length, h.cap.mock.calls.length]).toEqual(["SENT", 0, 0]);
  });

  it("sent, but saving fails: nothing is given back", async () => {
    seedCampaign(1);
    h.batch.mockImplementationOnce(async () => {
      for (let i = 0; i < 3; i++) db.failOnce("emailSend", "updateMany", new Error("db"));
      return ["re-1"];
    });
    await expect(dispatch()).rejects.toThrow("db");
    expect(spent()).toBe(1);
  });

  it("given back for opt-outs since the look and for refused emails, not for unknown ones", async () => {
    seedCampaign(3);
    h.cap.mockImplementationOnce(async () => {
      optOut(1);
      return CAP;
    });
    h.batch.mockRejectedValueOnce(resendError(429));
    await expect(dispatch()).rejects.toThrow();
    expect([h.cap.mock.calls[0], spent()]).toEqual([["a", 3], 0]);
    expect(h.release.mock.calls.every((c) => c[0] === "a")).toBe(true);
    h.batch.mockRejectedValueOnce(new Error("connection lost"));
    await dispatch().catch(() => undefined);
    expect(sends().map((s) => s.status)).toEqual(["UNKNOWN", "UNKNOWN"]);
    expect(spent()).toBe(2);
  });

  it("given back when the claim is refused", async () => {
    seedCampaign(3);
    db.failOnce("emailSend", "createMany", new Error("db"));
    await expect(dispatch()).rejects.toThrow("db");
    expect([h.cap.mock.calls.length, spent()]).toEqual([1, 0]);
  });
});

describe("the dispatch job", () => {
  it("claim, unit and row before the request; chunks of 100; then SENT", async () => {
    seedCampaign(250);
    h.batch.mockImplementationOnce(async (mails: unknown[]) => {
      expect(attempts()).toHaveLength(100);
      expect(sends().every((s) => s.status === "QUEUED")).toBe(true);
      expect(units()).toBe(100);
      return mails.map(() => `re-${++ids}`);
    });
    await dispatch();

    expect(h.batch.mock.calls.map((c) => c[0].length)).toEqual([100, 100, 50]);
    expect(new Set(mailed()).size).toBe(250);
    expect(attempts().every((a) => a.state === "ACCEPTED" && a.units === 1 && !a.campaignId)).toBe(true);
    expect(attempts().map((a) => a.recipientId).sort()).toEqual(sends().map((s) => s.id).sort());
    expect(sends().every((s) => s.status === "SENT" && s.providerMessageId)).toBe(true);
    expect(campaign()).toMatchObject({ status: "SENT", totalSent: 250, totalRecipients: 250 });
    expect(units()).toBe(250);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("two copies at once: one email each, one unit each", async () => {
    seedCampaign(150);
    await Promise.all([dispatchToTheEnd(), dispatchToTheEnd({ run: RUN() + 1 })]);
    expect(mailed()).toHaveLength(150);
    expect(new Set(mailed()).size).toBe(150);
    expect([sends().length, units(), campaign().totalSent]).toEqual([150, 150, 150]);
    expect(campaign().status).toBe("SENT");
  });

  it.each([
    ["a 500", () => h.batch.mockRejectedValueOnce(resendError(500))],
    ["a cut connection", () => h.batch.mockRejectedValueOnce(new TypeError("fetch failed"))],
    ["a 2xx without ids", () => h.batch.mockResolvedValueOnce([null, null])],
  ])("%s: UNKNOWN, units kept, SENT, and never mailed again", async (_what, arrange) => {
    seedCampaign(2);
    arrange();
    await dispatch();
    expect(sends().map((s) => [s.status, s.errorMessage])).toEqual([["UNKNOWN", "result_unknown"], ["UNKNOWN", "result_unknown"]]);
    expect(attempts().every((a) => a.state === "UNKNOWN")).toBe(true);
    expect([units(), campaign().totalSent, campaign().status]).toEqual([2, 0, "SENT"]);

    await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "SENDING" } });
    await dispatch();
    expect(h.batch).toHaveBeenCalledTimes(1);
    expect(units()).toBe(2);
  });

  it("refused for good: FAILED, units back, the next chunk goes on, asked again only in a later run", async () => {
    seedCampaign(150);
    refuse(new Set(Array.from({ length: 100 }, (_, i) => address(i + 1))));
    const run = RUN();
    await dispatch({ run });
    expect(h.batch).toHaveBeenCalledTimes(16);
    expect(sends().filter((s) => s.status === "FAILED")).toHaveLength(100);
    expect(JSON.stringify(sends().map((s) => s.errorMessage))).not.toContain("private");
    expect([units(), campaign().status, campaign().totalSent]).toEqual([50, "SENT", 50]);

    // The same run again, for example after a restart.
    await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "SENDING" } });
    await dispatch({ run });
    expect(h.batch).toHaveBeenCalledTimes(16);

    await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "SENDING" } });
    refuse(new Set());
    await dispatch({ run: Date.now() + 1000 });
    expect(h.batch).toHaveBeenCalledTimes(17);
    expect(sends()).toHaveLength(150);
    expect(sends().every((s) => s.status === "SENT")).toBe(true);
    expect([units(), campaign().totalSent]).toEqual([150, 150]);
  });

  it.each([429, 401])("%i: no row, no unit, the job fails for BullMQ to retry, then each once", async (status) => {
    seedCampaign(2);
    h.batch.mockRejectedValueOnce(resendError(status));
    const run = RUN();
    await expect(dispatch({ run })).rejects.toThrow("campaign batch not sent, try later");
    expect([sends(), units()]).toEqual([[], 0]);
    expect(attempts().every((a) => a.state === "RELEASED")).toBe(true);
    expect(campaign().status).toBe("SENDING");

    await dispatch({ run });
    expect(sends().map((s) => s.status)).toEqual(["SENT", "SENT"]);
    expect([units(), campaign().status]).toEqual([2, "SENT"]);
  });

  it("another run's request is out: not SENT yet, looks again in 30 seconds, and mails them if it is refused", async () => {
    seedCampaign(150);
    const newer = job({ run: RUN() + 1 });
    h.batch.mockImplementationOnce(async () => {
      await expect(emailCampaignDispatch(newer as never, "token")).rejects.toMatchObject({ name: "DelayedError" });
      expect(campaign().status).toBe("SENDING");
      throw resendError(429);
    });
    await expect(dispatch()).rejects.toThrow("try later");
    expect(sends()).toHaveLength(50);
    const [[at, token]] = newer.moveToDelayed.mock.calls as unknown as Array<[number, string]>;
    expect(token).toBe("token");
    expect(Math.round((at - Date.now()) / 1000)).toBe(30);

    await emailCampaignDispatch(newer as never, "token");
    expect([sends().length, units(), campaign().status, campaign().totalSent]).toEqual([150, 150, "SENT", 150]);
  });

  it("another run claimed them between the look and the claim: looks again too", async () => {
    seedCampaign(2);
    db.after("contact", "findMany", () =>
      db.seed("contactAttempt", { id: "x", organizationId: "a", stepKey: keyOf(address(1)), channel: "EMAIL", state: "CLAIMED", units: 1, claimedAt: new Date() }));
    await expect(dispatch()).rejects.toMatchObject({ name: "DelayedError" });
    expect([mailed(), campaign().status]).toEqual([[address(2)], "SENDING"]);
  });

  it.each([
    ["unknown", 503, "UNKNOWN", 200],
    ["refused for good", 422, "FAILED", 0],
  ])("two whole batches in a row %s: paused, the rest is mailed on resume", async (_what, status, row, charged) => {
    seedCampaign(350);
    h.batch.mockRejectedValue(resendError(status));
    await dispatch();
    expect(h.batch).toHaveBeenCalledTimes(status === 422 ? 30 : 2);
    expect(sends().map((s) => s.status)).toEqual(Array(200).fill(row));
    expect([units(), campaign().status, audits()]).toEqual([charged, "PAUSED", ["WORK_PAUSED_EMAIL_SEND_FAILED"]]);

    h.batch.mockImplementation(async (mails: unknown[]) => mails.map(() => `re-${++ids}`));
    await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "SENDING" } });
    await dispatch({ run: Date.now() + 1000 });
    expect([campaign().status, campaign().totalSent]).toEqual(["SENT", row === "FAILED" ? 350 : 150]);
  });

  it("failed batches with a good one between them don't pause", async () => {
    seedCampaign(300);
    h.batch.mockRejectedValueOnce(resendError(503));
    h.batch.mockImplementationOnce(async (mails: unknown[]) => mails.map(() => `re-${++ids}`));
    h.batch.mockRejectedValueOnce(resendError(503));
    await dispatch();
    expect([campaign().status, campaign().totalSent]).toEqual(["SENT", 100]);
  });

  it("try later after a chunk that worked: put back, so that it uses up no try", async () => {
    seedCampaign(150);
    h.batch.mockImplementationOnce(async (mails: unknown[]) => mails.map(() => `re-${++ids}`));
    h.batch.mockRejectedValueOnce(resendError(429));
    const run = job();
    await expect(emailCampaignDispatch(run as never)).rejects.toMatchObject({ name: "DelayedError" });
    expect(run.moveToDelayed).toHaveBeenCalledTimes(1);
    expect([sends().length, units(), campaign().status]).toEqual([100, 100, "SENDING"]);
    // Its place was kept, so it looks once more from the beginning.
    await expect(emailCampaignDispatch(run as never)).rejects.toMatchObject({ name: "DelayedError" });
    await emailCampaignDispatch(run as never);
    expect([campaign().status, campaign().totalSent]).toEqual(["SENT", 150]);
  });

  it("ten good batches: put back, and the next turn goes on after them", async () => {
    seedCampaign(1_250);
    const queued = job();
    await expect(emailCampaignDispatch(queued as never, "token")).rejects.toMatchObject({ name: "DelayedError" });
    expect(h.batch).toHaveBeenCalledTimes(10);
    expect(queued.data.next).toEqual({ after: address(1_000), underWay: false, failed: 0, sent: true, owed: false, again: false });
    expect(campaign().status).toBe("SENDING");

    // Added before the place where the next turn goes on.
    db.seed("emailRecipientListMember", { id: "early", listId: "list", email: "early@prospect.test", unsubscribedAt: null });
    await expect(emailCampaignDispatch(queued as never, "token")).rejects.toMatchObject({ name: "DelayedError" });
    expect(h.batch).toHaveBeenCalledTimes(13);
    expect(campaign().status).toBe("SENDING");
    await emailCampaignDispatch(queued as never, "token");
    expect(h.batch).toHaveBeenCalledTimes(14);
    expect(new Set(mailed()).size).toBe(1_251);
    expect(mailed()).toHaveLength(1_251);
    expect(campaign()).toMatchObject({ status: "SENT", totalSent: 1_251 });
  });

  it("someone under way in an earlier turn is looked at again from the beginning", async () => {
    seedCampaign(150);
    db.seed("contactAttempt", { id: "x", organizationId: "a", stepKey: keyOf(address(1)), state: "CLAIMED", channel: "EMAIL", claimedAt: new Date() });
    db.seed("emailSend", { id: "s", campaignId: "c", organizationId: "a", email: address(1), status: "QUEUED" });
    const queued = job({ next: { after: address(100), underWay: true, failed: 0, sent: true } });
    await expect(emailCampaignDispatch(queued as never)).rejects.toMatchObject({ name: "DelayedError" });
    expect(mailed()).toHaveLength(50);
    expect(queued.data.next).toBeUndefined();
    expect(campaign().status).toBe("SENDING");
  });

  it("Resend is busy again and again: put back each time, no try used, then each once", async () => {
    seedCampaign(250);
    const busy = Object.assign(resendError(429), { busy: true });
    const ok = async (mails: unknown[]) => mails.map(() => `re-${++ids}`);
    h.batch.mockImplementationOnce(ok);
    for (let i = 0; i < 6; i++) h.batch.mockRejectedValueOnce(busy);
    await dispatchToTheEnd();
    expect(h.batch).toHaveBeenCalledTimes(9);
    expect(units()).toBe(250);
    expect(sends()).toHaveLength(250);
    expect(campaign()).toMatchObject({ status: "SENT", totalSent: 250 });
    expect(audits()).not.toContain("WORK_PAUSED_EMAIL_SEND_FAILED");
  });

  it("busy between two failed batches: paused all the same", async () => {
    seedCampaign(1_000);
    h.batch
      .mockRejectedValueOnce(resendError(500))
      .mockRejectedValueOnce(Object.assign(resendError(429), { busy: true }))
      .mockRejectedValueOnce(resendError(500));
    await dispatchToTheEnd();
    expect(h.batch).toHaveBeenCalledTimes(3);
    expect(campaign().status).toBe("PAUSED");
    expect(audits()).toContain("WORK_PAUSED_EMAIL_SEND_FAILED");
  });

  it("refused at the start of a turn after a good one: put back, no try used", async () => {
    seedCampaign(200);
    h.batch.mockRejectedValueOnce(resendError(401));
    const queued = job({ next: { after: address(100), underWay: false, failed: 0, sent: true } });
    await expect(emailCampaignDispatch(queued as never)).rejects.toMatchObject({ name: "DelayedError" });
    // Not for ever: the next refusal does use one.
    h.batch.mockRejectedValueOnce(resendError(401));
    await expect(emailCampaignDispatch(queued as never)).rejects.toThrow("try later");
  });

  it("a batch is measured as it is sent", async () => {
    seedCampaign(100, { htmlBody: "\u0001".repeat(100_000) });
    await dispatchToTheEnd();
    const bytes = h.batch.mock.calls.map((c) => Buffer.byteLength(JSON.stringify(c[0].map((m: Row) => m.html))));
    expect(Math.max(...bytes)).toBeLessThan(4_100_000);
    expect(mailed()).toHaveLength(100);
  });

  it("the footers count towards the size of a batch", async () => {
    seedCampaign(100, { htmlBody: "x".repeat(39_990) });
    await dispatchToTheEnd();
    expect([h.batch.mock.calls.length, mailed().length]).toEqual([2, 100]);
  });

  it("large emails go out in smaller batches, each person once, also with opt-outs", async () => {
    seedCampaign(25, { htmlBody: "x".repeat(490_000) });
    for (let n = 1; n <= 9; n++) db.seed("emailSuppression", { id: `o${n}`, organizationId: "a", email: address(n), reason: "UNSUBSCRIBED" });
    await dispatch();
    expect(h.batch.mock.calls.every((c) => c[0].length <= 8)).toBe(true);
    expect(mailed()).toEqual(Array.from({ length: 16 }, (_v, i) => address(i + 10)));
    expect([units(), campaign().status]).toEqual([16, "SENT"]);
  });

  it("an email that merge tags make too large: paused, nothing claimed or sent", async () => {
    seedCampaign(2, { htmlBody: "{{company}}".repeat(18_000) });
    db.seed("contact", { id: "k", organizationId: "a", email: address(1), businessName: "&".repeat(100_000) });
    await dispatch();
    expect([attempts(), sends(), mailed(), units()]).toEqual([[], [], [], 0]);
    expect([campaign().status, audits()]).toEqual(["PAUSED", ["WORK_PAUSED_EMAIL_TOO_LARGE"]]);
  });

  it("merges the organisation's own contact, never another's at the same address", async () => {
    seedCampaign(1, { htmlBody: "<p>{{company}}|{{phone}}{{contact.phone}}</p>" });
    db.seed("contact", { id: "theirs", organizationId: "b", email: address(1), businessName: "Theirs", phone: "222" });
    await dispatch();
    expect(h.batch.mock.calls[0][0][0]).toMatchObject({ subject: "Hi", html: expect.stringMatching(/^<p>\|<\/p>\n/) });

    db.seed("contact", { id: "ours", organizationId: "a", email: address(2), businessName: "Ours <1>", phone: "111" });
    db.seed("contact", { id: "theirs2", organizationId: "b", email: address(2), businessName: "Theirs", phone: "222" });
    db.seed("emailRecipientListMember", { id: "m2", listId: "list", email: address(2), unsubscribedAt: null });
    await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "SENDING" } });
    await dispatch();
    expect(h.batch.mock.calls[1][0][0]).toMatchObject({ html: expect.stringMatching(/^<p>Ours &lt;1&gt;\|111<\/p>\n/) });
    expect(sends().map((s) => s.contactId)).toEqual([null, "ours"]);
  });

  it("the subject is one line of plain text", async () => {
    seedCampaign(1, { subject: "Hi {{company}}" });
    db.seed("contact", { id: "k", organizationId: "a", email: address(1), businessName: "Jane\r\nBcc: x@y.test <b>&\u2028Co" });
    await dispatch();
    expect(h.batch.mock.calls[0][0][0].subject).toBe("Hi Jane Bcc: x@y.test <b>& Co");
  });

  it("rows from before there were claims count as mailed, also failed ones", async () => {
    seedCampaign(3);
    db.seed("emailSend",
      { id: "s1", campaignId: "c", organizationId: "a", email: address(1), status: "FAILED", failedAt: OLD() },
      { id: "s2", campaignId: "c", organizationId: "a", email: address(2), status: "SENT", failedAt: null });
    await dispatch();
    expect(mailed()).toEqual([address(3)]);
    expect(db.row("emailSend", "s1")!.status).toBe("FAILED");
    expect(campaign().status).toBe("SENT");
  });

  it("an attempt that is taken but has no row is not mailed", async () => {
    seedCampaign(2);
    db.seed("contactAttempt", { id: "x", organizationId: "a", stepKey: keyOf(address(1)), state: "UNKNOWN" });
    await dispatch();
    expect(mailed()).toEqual([address(2)]);
    expect(campaign().status).toBe("SENT");
  });

  it("opt-outs, people who left and other organisations' members get nothing", async () => {
    seedCampaign(3);
    db.seed("emailSuppression", { id: "o", organizationId: null, email: address(1), reason: "UNSUBSCRIBED" });
    await prisma.emailRecipientListMember.update({ where: { id: "m2" }, data: { unsubscribedAt: new Date() } });
    db.seed("emailRecipientList", { id: "theirs", organizationId: "b", deletedAt: null });
    db.seed("emailCampaignList", { campaignId: "c", listId: "theirs" });
    db.seed("emailRecipientListMember", { id: "t", listId: "theirs", email: "x@theirs.test", unsubscribedAt: null });
    await dispatch();
    expect(mailed()).toEqual([address(3)]);
    expect([units(), campaign().totalRecipients, campaign().status]).toEqual([1, 1, "SENT"]);
  });

  it.each([
    ["leaves the list", () => prisma.emailRecipientListMember.update({ where: { id: "m1" }, data: { unsubscribedAt: new Date() } }), [address(2)]],
    ["is removed", () => prisma.emailRecipientListMember.delete({ where: { id: "m1" } }), [address(2)]],
    ["opts out", async () => db.seed("emailSuppression", { id: "o", organizationId: "a", email: address(1), reason: "UNSUBSCRIBED" }), [address(2)]],
  ])("someone who %s between the look and the claim is not mailed", async (_what, change, expected) => {
    seedCampaign(2);
    db.after("contact", "findMany", () => void change());
    await dispatch();
    expect(mailed()).toEqual(expected);
    expect([units(), sends().length, campaign().status]).toEqual([1, 1, "SENT"]);
  });

  it.each([
    ["paused", { status: "PAUSED" }],
    ["deleted", { deletedAt: new Date() }],
  ])("a campaign %s between the look and the claim: nothing sent or kept", async (_what, data) => {
    seedCampaign(2);
    db.after("contact", "findMany", () => void prisma.emailCampaign.update({ where: { id: "c" }, data: data as never }));
    await dispatch();
    expect([mailed(), attempts(), sends(), units()]).toEqual([[], [], [], 0]);
  });

  it("paused between two chunks: the job ends and nothing queues itself", async () => {
    seedCampaign(150);
    h.batch.mockImplementationOnce(async (mails: unknown[]) => {
      await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "PAUSED" } });
      return mails.map(() => `re-${++ids}`);
    });
    await dispatch();
    expect([mailed().length, campaign().status, campaign().totalSent]).toEqual([100, "PAUSED", 100]);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("allowance used up: PAUSED with an audit row, nothing claimed; resumed, only the rest", async () => {
    db.reset();
    seedOrg("a", 100);
    seedCampaign(150);
    await dispatch();
    expect([mailed().length, units(), attempts().length, campaign().status]).toEqual([100, 100, 100, "PAUSED"]);
    expect(audits()).toEqual(["WORK_PAUSED_EMAIL_QUOTA"]);

    await prisma.plan.update({ where: { id: "plan-a" }, data: { maxEmailsPerMonth: 150 } });
    await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "SENDING" } });
    await dispatch();
    expect([new Set(mailed()).size, mailed().length, units(), campaign().status]).toEqual([150, 150, 150, "SENT"]);
  });

  it.each(["SUSPENDED", "CANCELED"])("organisation %s: paused, nothing kept", async (status) => {
    seedCampaign(2);
    await prisma.organization.update({ where: { id: "a" }, data: { status: status as never } });
    await dispatch();
    expect([mailed(), attempts(), campaign().status]).toEqual([[], [], "PAUSED"]);
  });

  it("shutting down: the same job is put back, and nothing is claimed", async () => {
    seedCampaign(2);
    h.stopping.aborted = true;
    const queued = job();
    await expect(emailCampaignDispatch(queued as never, "token")).rejects.toThrow();
    expect(queued.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "token");
    expect([mailed(), attempts(), campaign().status]).toEqual([[], [], "SENDING"]);
  });

  it("a result that can't be saved for one person doesn't stop the others' being saved", async () => {
    seedCampaign(3);
    for (let i = 0; i < 3; i++) db.failOnce("emailSend", "updateMany");
    await expect(dispatch()).rejects.toThrow("database unavailable");
    expect(sends().map((s) => s.status).sort()).toEqual(["QUEUED", "SENT", "SENT"]);
    await expect(dispatch()).rejects.toMatchObject({ name: "DelayedError" });
    expect(campaign().status).toBe("SENDING");
    // As the timer does two minutes later.
    await prisma.emailSend.updateMany({ where: { status: "QUEUED" }, data: { status: "UNKNOWN" } });
    await dispatch();
    expect(campaign().status).toBe("SENT");
    expect(h.batch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["deleted", { deletedAt: new Date() }],
    ["DRAFT", { status: "DRAFT" }],
    ["PAUSED", { status: "PAUSED" }],
    ["SENT", { status: "SENT" }],
  ])("a %s campaign: nothing", async (_what, over) => {
    seedCampaign(2, over);
    const before = db.snapshot();
    await dispatch();
    expect(db.snapshot()).toEqual(before);
    expect(mailed()).toEqual([]);
  });

  it("a job without a run time, from before claims, does nothing", async () => {
    seedCampaign(2);
    await dispatch({ run: undefined });
    expect(mailed()).toEqual([]);
  });

  it("a scheduled job starts only at the date the row still has", async () => {
    const at = Date.now() - 1000;
    seedCampaign(2, { status: "SCHEDULED", scheduledAt: new Date(at) });
    await dispatch({ run: at - 60_000, scheduledAt: at - 60_000 });
    await dispatch();
    expect([mailed(), campaign().status]).toEqual([[], "SCHEDULED"]);
    await dispatch({ run: at, scheduledAt: at });
    expect([mailed().length, campaign().status]).toEqual([2, "SENT"]);
  });

  it("a scheduled job does nothing after 'send now' cleared the date", async () => {
    seedCampaign(2);
    await dispatch({ run: 1, scheduledAt: 1 });
    expect(mailed()).toEqual([]);
  });

  it.each([
    ["suspended", "PAUSED", () => prisma.coldEmailDomain.update({ where: { id: "dom" }, data: { status: "SUSPENDED" } })],
    ["removed", "FAILED", () => prisma.coldEmailDomain.delete({ where: { id: "dom" } })],
  ])("sender domain %s after the first chunk: the next isn't sent, %s", async (_what, status, change) => {
    seedCampaign(150);
    h.batch.mockImplementationOnce(async (mails: unknown[]) => {
      await change();
      return mails.map(() => `re-${++ids}`);
    });
    await dispatch();
    expect([mailed().length, attempts().length, units(), campaign().status]).toEqual([100, 100, 100, status]);
    expect(db.rows("auditLog").map((r) => r.action)).toEqual(status === "PAUSED" ? ["WORK_PAUSED_SENDER_DOMAIN"] : []);
  });

  it("refused by another copy of this run between the look and the claim: not asked again", async () => {
    seedCampaign(2);
    db.after("contact", "findMany", () =>
      db.seed("emailSend", { id: "other", campaignId: "c", organizationId: "a", email: address(1), status: "FAILED", failedAt: new Date(Date.now() + 1000) }));
    await dispatch();
    expect(mailed()).toEqual([address(2)]);
    expect([units(), db.row("emailSend", "other")!.status]).toEqual([1, "FAILED"]);
  });

  it.each([
    ["paused", { status: "PAUSED" }],
    ["deleted", { deletedAt: new Date() }],
  ])("%s just as the last chunk ends: not turned into SENT, no automation", async (_what, data) => {
    seedCampaign(2);
    h.automations = true;
    db.seed("emailAutomation", { id: "au", organizationId: "a", trigger: "CAMPAIGN_COMPLETE", active: true, deletedAt: null });
    h.batch.mockImplementationOnce(async (mails: unknown[]) => {
      // The next look at the lists finds nobody left.
      db.after("emailRecipientListMember", "findMany", () =>
        void prisma.emailCampaign.update({ where: { id: "c" }, data: data as never }));
      return mails.map(() => `re-${++ids}`);
    });
    await dispatch();
    expect(campaign()).toMatchObject(data);
    expect(campaign().status).not.toBe("SENT");
    expect(h.triggered).not.toHaveBeenCalled();
  });

  it("two copies finish: the campaign-complete automation starts once", async () => {
    h.automations = true;
    seedCampaign(2);
    db.seed("emailAutomation", { id: "au", organizationId: "a", trigger: "CAMPAIGN_COMPLETE", active: true, deletedAt: null });
    await Promise.all([dispatchToTheEnd(), dispatchToTheEnd({ run: RUN() + 1 })]);
    expect(campaign().status).toBe("SENT");
    expect(h.triggered.mock.calls).toEqual([["a", "CAMPAIGN_COMPLETE", { data: { campaignId: "c" } }]]);
  });

  it("an address stored only with capitals is mailed, once", async () => {
    seedCampaign(1);
    await prisma.emailRecipientListMember.update({ where: { id: "m1" }, data: { email: "Ann@Prospect.Test" } });
    await dispatch();
    expect(mailed()).toEqual(["ann@prospect.test"]);
  });

  it("a reply-to that is one of our own reply addresses is dropped", async () => {
    seedCampaign(1, { replyTo: "anything@reply.callora-test.example" });
    await dispatch();
    expect(h.batch.mock.calls[0][0][0].reply_to).toBeUndefined();
  });

  it("the customer's own reply-to is used", async () => {
    seedCampaign(1, { replyTo: "sales@a.test" });
    await dispatch();
    expect(h.batch.mock.calls[0][0][0]).toMatchObject({ reply_to: "sales@a.test", from: "Ann <ann@a.test>" });
  });

  it("logs no address, step key or vendor text", async () => {
    seedCampaign(2);
    h.batch.mockRejectedValueOnce(resendError(500));
    await dispatch();
    const logged = JSON.stringify(Object.values(h.log).flatMap((f) => f.mock.calls));
    expect(logged).not.toMatch(/prospect|private text|marketing:/);
    expect(h.reportError).toHaveBeenCalledTimes(1);
  });
});

describe("send, schedule, pause and resume", () => {
  const LATER = () => new Date(Date.now() + 3_600_000);
  const queued = () => h.add.mock.calls.map((c) => ({ data: c[1] as Row, opts: c[2] as Row }));

  it("send twice at once: one job, the other gets 409", async () => {
    seedCampaign(2, { status: "DRAFT" });
    const both = await Promise.all([api("POST", "/campaigns/c/send"), api("POST", "/campaigns/c/send")]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(queued()).toHaveLength(1);
    const [{ data, opts }] = queued();
    expect(data).toEqual({ campaignId: "c", organizationId: "a", run: expect.any(Number) });
    expect(opts.jobId).toBe(`dispatch-c-${data.run}`);
    const { acceptedByBullMQ } = await vi.importActual<{ acceptedByBullMQ(o: Row): boolean }>(
      "../../../../tests/_helpers/bullmq-accepts",
    );
    expect(acceptedByBullMQ(opts)).toBe(true);
    expect(campaign()).toMatchObject({ status: "SENDING", scheduledAt: null });
  });

  it("schedule stores its time in the job; the same date again is 409", async () => {
    seedCampaign(2, { status: "DRAFT" });
    const scheduledAt = LATER().toISOString();
    expect((await api("POST", "/campaigns/c/schedule", { scheduledAt })).status).toBe(200);
    expect((await api("POST", "/campaigns/c/schedule", { scheduledAt })).status).toBe(409);
    const at = Date.parse(scheduledAt);
    expect(queued()).toHaveLength(1);
    expect(queued()[0].data).toMatchObject({ run: at, scheduledAt: at });
    expect(queued()[0].opts.jobId).toBe(`dispatch-c-${at}`);
    expect(queued()[0].opts.delay).toBeGreaterThan(3_500_000);
  });

  it("resume with the date still ahead schedules again; with a date passed it sends now", async () => {
    const ahead = LATER();
    seedCampaign(2, { status: "PAUSED", scheduledAt: ahead });
    expect((await api("POST", "/campaigns/c/resume")).body.status).toBe("SCHEDULED");
    expect(queued()[0].data).toMatchObject({ scheduledAt: ahead.getTime() });

    await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "PAUSED", scheduledAt: OLD() } });
    expect((await api("POST", "/campaigns/c/resume")).body.status).toBe("SENDING");
    expect(queued()[1].data.scheduledAt).toBeUndefined();
  });

  it("resume twice at once: one job, the other gets 409", async () => {
    seedCampaign(2, { status: "PAUSED" });
    const both = await Promise.all([api("POST", "/campaigns/c/resume"), api("POST", "/campaigns/c/resume")]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(queued()).toHaveLength(1);
  });

  it.each([
    ["send", "DRAFT", undefined],
    ["schedule", "DRAFT", { scheduledAt: LATER().toISOString() }],
    ["resume", "PAUSED", undefined],
  ])("%s: the job can't be queued, so PAUSED and 503", async (action, status, body) => {
    seedCampaign(2, { status });
    h.add.mockRejectedValueOnce(new Error("redis down"));
    const res = await api("POST", `/campaigns/c/${action}`, body);
    expect(res).toMatchObject({ status: 503, body: { error: "queue_unavailable" } });
    expect(campaign().status).toBe("PAUSED");
    expect(db.rows("auditLog")).toMatchObject([{ action: "WORK_PAUSED_EMAIL_JOB_LOST", entityId: "c", organizationId: "a" }]);
  });

  it.each([
    ["moved to another date", { scheduledAt: new Date(Date.now() + 7_200_000) }],
    ["deleted", { deletedAt: new Date() }],
  ])("%s between the look and the change: 409, nothing queued or changed", async (_what, meanwhile) => {
    seedCampaign(2, { status: "SCHEDULED", scheduledAt: LATER() });
    // The fake database writes before the first await, so this is done in time.
    db.after("emailCampaign", "findFirst", () => void prisma.emailCampaign.updateMany({ where: { id: "c" }, data: meanwhile }));
    expect((await api("POST", "/campaigns/c/send")).status).toBe(409);
    expect(queued()).toEqual([]);
    expect(campaign()).toMatchObject({ status: "SCHEDULED", ...meanwhile });
  });

  it("queueing fails after the campaign has changed: it is left alone", async () => {
    seedCampaign(2, { status: "DRAFT" });
    h.add.mockImplementationOnce(async () => {
      await prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "SENT" } });
      throw new Error("redis down");
    });
    expect((await api("POST", "/campaigns/c/send")).status).toBe(503);
    expect(campaign().status).toBe("SENT");
  });

  it.each(["send", "schedule", "resume", "pause"])("%s of a deleted campaign, or another organisation's: 404", async (action) => {
    seedCampaign(2, { status: "PAUSED", deletedAt: new Date() });
    seedOrg("b");
    const before = db.snapshot();
    const body = { scheduledAt: LATER().toISOString() };
    expect((await api("POST", `/campaigns/c/${action}`, body)).status).toBe(404);
    await prisma.emailCampaign.update({ where: { id: "c" }, data: { deletedAt: null } });
    before.emailCampaign[0].deletedAt = null;
    expect((await api("POST", `/campaigns/c/${action}`, body, "b")).status).toBe(404);
    expect(db.snapshot()).toEqual(before);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("pause doesn't reopen a campaign that finished in between", async () => {
    seedCampaign(2);
    db.after("emailCampaign", "findFirst", () =>
      void prisma.emailCampaign.update({ where: { id: "c" }, data: { status: "SENT" } }));
    expect((await api("POST", "/campaigns/c/pause")).status).toBe(409);
    expect(campaign().status).toBe("SENT");
  });

  it("a campaign that starts to send while it is being deleted stays (CAL-191)", async () => {
    seedCampaign(2);
    await prisma.emailCampaign.updateMany({ where: { id: "c" }, data: { status: "DRAFT" } });
    db.after("emailCampaign", "findFirst", () =>
      void prisma.emailCampaign.updateMany({ where: { id: "c" }, data: { status: "SENDING" } }));
    expect((await api("DELETE", "/campaigns/c")).status).toBe(409);
    expect(db.row("emailCampaign", "c")).toMatchObject({ status: "SENDING" });
    expect(db.row("emailCampaign", "c")!.deletedAt ?? null).toBeNull();
    expect(db.rows("auditLog").filter((r) => r.action === "EMAIL_CAMPAIGN_DELETE")).toEqual([]);
    await prisma.emailCampaign.updateMany({ where: { id: "c" }, data: { status: "PAUSED" } });
    expect((await api("DELETE", "/campaigns/c")).status).toBe(204);
  });

  it("another organisation can't delete it", async () => {
    seedCampaign(2, { status: "DRAFT" });
    seedOrg("b");
    const before = db.snapshot();
    expect((await api("DELETE", "/campaigns/c", undefined, "b")).status).toBe(404);
    expect(db.snapshot()).toEqual(before);
  });

  it("the job of a scheduled campaign that was deleted changes nothing", async () => {
    const at = LATER();
    seedCampaign(2, { status: "SCHEDULED", scheduledAt: at });
    expect((await api("DELETE", "/campaigns/c")).status).toBe(204);
    const before = db.snapshot();
    await dispatch({ run: at.getTime(), scheduledAt: at.getTime() });
    expect(db.snapshot()).toEqual(before);
    expect(mailed()).toEqual([]);
  });

  it("analytics counts the unknown results of the caller's campaign", async () => {
    seedCampaign(2);
    db.seed("emailSend",
      { id: "u", campaignId: "c", organizationId: "a", email: address(1), status: "UNKNOWN" },
      { id: "s", campaignId: "c", organizationId: "a", email: address(2), status: "SENT" });
    expect((await api("GET", "/campaigns/c/analytics")).body.totals.unknown).toBe(1);
    expect((await api("GET", "/campaigns/c/analytics", undefined, "b")).status).toBe(404);
  });
});

describe("the timer and campaigns without a job", () => {
  const AT = new Date(Date.now() + 3_600_000);
  const jobFor = (data: Row) => ({ data: { campaignId: "c", organizationId: "a", ...data } });

  it.each([
    ["SENDING", null],
    ["SCHEDULED", AT],
  ])("%s without a job: PAUSED with an audit row, nothing queued or sent", async (status, scheduledAt) => {
    seedCampaign(2, { status, scheduledAt });
    await emailSweep();
    expect(campaign().status).toBe("PAUSED");
    expect(audits()).toEqual(["WORK_PAUSED_EMAIL_JOB_LOST"]);
    expect(h.add).not.toHaveBeenCalled();
    expect(mailed()).toEqual([]);
  });

  it.each([
    ["SENDING", null, { run: 5 }],
    ["SENDING", AT, { run: AT.getTime(), scheduledAt: AT.getTime() }],
    ["SCHEDULED", AT, { run: AT.getTime(), scheduledAt: AT.getTime() }],
  ])("%s with its job: left alone", async (status, scheduledAt, data) => {
    seedCampaign(2, { status, scheduledAt });
    h.getJobs.mockResolvedValue([jobFor(data)]);
    await emailSweep();
    expect(campaign().status).toBe(status);
  });

  it.each([
    ["a job from before claims", "SENDING", null, {}],
    ["the job of an earlier date", "SCHEDULED", AT, { run: 1, scheduledAt: 1 }],
    ["a job to send now, for a date ahead", "SCHEDULED", AT, { run: 1 }],
    ["another organisation's job", "SENDING", null, { run: 1, organizationId: "b" }],
  ])("%s doesn't count", async (_what, status, scheduledAt, data) => {
    seedCampaign(2, { status, scheduledAt });
    h.getJobs.mockResolvedValue([jobFor(data)]);
    await emailSweep();
    expect(campaign().status).toBe("PAUSED");
  });

  it("changed less than a minute ago: left alone", async () => {
    seedCampaign(2, { updatedAt: new Date() });
    await emailSweep();
    expect(campaign().status).toBe("SENDING");
  });

  it("the queue can't be read: nothing is paused, and it is reported", async () => {
    seedCampaign(2);
    h.getJobs.mockRejectedValue(new Error("redis down"));
    await emailSweep();
    expect(campaign().status).toBe("SENDING");
    expect(h.reportError).toHaveBeenCalledTimes(1);
  });

  it("one failure doesn't keep the other campaigns running", async () => {
    seedCampaign(2);
    db.seed("emailCampaign", { id: "d", organizationId: "b", status: "SENDING", scheduledAt: null, updatedAt: OLD() });
    db.failOnce("emailCampaign", "updateMany");
    await emailSweep();
    expect([campaign().status, db.row("emailCampaign", "d")!.status].sort()).toEqual(["PAUSED", "SENDING"]);
  });
});
