/** CAL-227 — the pages say why Callora paused something, and only then. */
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: req.headers["x-org"], role: "ADMIN" };
    next();
  },
}));
vi.mock("../lib/queue.js", () => {
  const queue = { add: async () => undefined };
  return { redisConnection: {}, coldReplyQueue: queue, coldSendQueue: queue, outreachTickQueue: queue, emailCampaignQueue: queue };
});

import { prisma } from "@callora/shared";
import coldRouter from "../routes/coldEmailSequences.js";
import outreachRouter from "../routes/outreachSequences.js";
import marketingRouter from "../routes/emailMarketing.js";
import { pauseColdSequence, pauseEmailCampaign, pauseOutreachSequence, type PauseAction } from "../lib/pauseBlockedOrgs.js";

const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: object[]): void;
  rows(model: string): Array<Record<string, unknown>>;
  failOnce(model: string, op: string): void;
};

let server: Server;
let base = "";
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/cold", coldRouter);
  app.use("/outreach", outreachRouter);
  app.use("/email", marketingRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.useRealTimers();
});

const call = async (method: string, path: string, org = "a") => {
  const res = await fetch(base + path, { method, headers: { "x-org": org } });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

type Pause = (org: string, id: string, action?: PauseAction) => Promise<void>;
const KINDS: Array<[string, string, string, string, Pause]> = [
  ["cold sequence", "coldSequence", "/cold/x", "RUNNING", pauseColdSequence],
  ["outreach sequence", "outreachSequence", "/outreach/x", "RUNNING", pauseOutreachSequence],
  ["email campaign", "emailCampaign", "/email/campaigns/x", "SENDING", (org, id, action) => pauseEmailCampaign(org, id, ["SENDING"], action)],
];

const ACTIONS: PauseAction[] = [
  "WORK_PAUSED_ORG_BLOCKED", "WORK_PAUSED_COLD_EMAIL_OFF", "WORK_PAUSED_TRIAL_CALL_CAP", "WORK_PAUSED_EMAIL_OFF",
  "WORK_PAUSED_EMAIL_JOB_LOST", "WORK_PAUSED_EMAIL_QUOTA", "WORK_PAUSED_SPEND_CAP", "WORK_PAUSED_EMAIL_TOO_LARGE",
  "WORK_PAUSED_EMAIL_SEND_FAILED", "WORK_PAUSED_SPAM_CHECK", "WORK_PAUSED_SENDER_DOMAIN", "WORK_PAUSED_POOL_CLOSED",
  "WORK_PAUSED_CALLER_NOT_SET_UP", "WORK_PAUSED_CALLS_REFUSED",
];

const ENTITY: Record<string, string> = { coldSequence: "ColdSequence", outreachSequence: "OutreachSequence", emailCampaign: "EmailCampaign" };
const OWN: Record<string, string[]> = {
  coldSequence: ["COLD_SEQUENCE_LAUNCH", "COLD_SEQUENCE_PAUSE", "COLD_SEQUENCE_RESUME"],
  outreachSequence: ["OUTREACH_SEQUENCE_LAUNCH", "OUTREACH_SEQUENCE_PAUSE", "OUTREACH_SEQUENCE_RESUME"],
  emailCampaign: ["EMAIL_CAMPAIGN_SEND", "EMAIL_CAMPAIGN_SCHEDULE", "EMAIL_CAMPAIGN_PAUSE", "EMAIL_CAMPAIGN_RESUME"],
};

let clock = 0;
beforeEach(() => {
  db.reset();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 27) + (clock += 1000) });
});
const later = () => vi.setSystemTime(Date.now() + 1000);

describe.each(KINDS)("%s", (_name, model, path, running, pause) => {
  const seed = (status = running) => db.seed(model, { id: "x", organizationId: "a", status, name: "n", deletedAt: null });
  const reason = async () => (await call("GET", path)).body.pausedReason;

  it("not paused: no reason", async () => {
    seed();
    expect(await reason()).toBeNull();
  });

  it.each(ACTIONS)("%s: says so", async (action) => {
    seed();
    await pause("a", "x", action);
    expect(await reason()).toMatch(/^Callora paused this because /);
  });

  it("the spending limit: advice that the customer can follow", async () => {
    seed();
    await pause("a", "x", "WORK_PAUSED_SPEND_CAP");
    expect(await reason()).toBe(
      "Callora paused this because your spending limit was reached. Wait until it starts again, then press Resume, or contact us to raise it.",
    );
  });

  it("running again: the old reason isn't shown", async () => {
    seed();
    await pause("a", "x", "WORK_PAUSED_SPEND_CAP");
    await (prisma as any)[model].updateMany({ where: { id: "x" }, data: { status: running } });
    expect(await reason()).toBeNull();
  });

  it.each(OWN[model])("paused without a row after %s: no old reason", async (action) => {
    seed();
    await pause("a", "x", "WORK_PAUSED_SPEND_CAP");
    later();
    db.seed("auditLog", { id: "own", action, entity: ENTITY[model], entityId: "x", organizationId: "a", createdAt: new Date() });
    expect(await reason()).toBeNull();
  });

  it("paused by the customer afterwards: no old reason", async () => {
    seed();
    await pause("a", "x", "WORK_PAUSED_SPEND_CAP");
    later();
    await (prisma as any)[model].updateMany({ where: { id: "x" }, data: { status: running } });
    const paused = await call("POST", `${path}/pause`);
    expect(paused.status).toBe(200);
    expect(db.rows("auditLog")).toHaveLength(2);
    expect(await reason()).toBeNull();
  });

  it("a row of another organisation or of another thing doesn't count", async () => {
    seed("PAUSED");
    const row = { action: "WORK_PAUSED_SPEND_CAP", createdAt: new Date() };
    const entity = ENTITY[model];
    db.seed("auditLog", { id: "3", ...row, entity: "Campaign", entityId: "x", organizationId: "a" });
    db.seed("auditLog", { id: "1", ...row, entity, entityId: "x", organizationId: "b" });
    db.seed("auditLog", { id: "2", ...row, entity, entityId: "y", organizationId: "a" });
    expect(await reason()).toBeNull();
    expect((await call("GET", path, "b")).status).toBe(404);
  });

  it("the audit log can't be read: the page still opens", async () => {
    seed("PAUSED");
    db.failOnce("auditLog", "findFirst");
    expect(await call("GET", path)).toMatchObject({ status: 200, body: { id: "x", pausedReason: null } });
  });
});

it("outreach counts the people whose result is unknown, only its own (CAL-167)", async () => {
  db.seed("outreachSequence", { id: "x", organizationId: "a", status: "RUNNING", name: "n", deletedAt: null });
  const person = (id: string, sequenceId: string, status: string, organizationId = "a") =>
    db.seed("outreachRecipient", { id, sequenceId, organizationId, status });
  person("1", "x", "UNKNOWN");
  person("2", "x", "UNKNOWN");
  person("3", "x", "ACTIVE");
  person("4", "other", "UNKNOWN");
  person("5", "x", "UNKNOWN", "b");
  expect((await call("GET", "/outreach/x")).body.unknownRecipients).toBe(2);
  expect((await call("GET", "/outreach/x", "b")).status).toBe(404);
});
