/** CAL-241 — the text of a saved step or campaign can be changed while it isn't running. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../lib/queue.js", () => ({ redisConnection: {}, emailCampaignQueue: {}, emailAutomationQueue: {}, coldSendQueue: {}, coldReplyQueue: {} }));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user: unknown }).user = { userId: "u", organizationId: "a", role: "ADMIN" };
    next();
  },
}));

import { prisma } from "@callora/shared";
import coldRouter from "../routes/coldEmailSequences.js";
import marketingRouter from "../routes/emailMarketing.js";
import outreachRouter from "../routes/outreachSequences.js";

type Row = Record<string, unknown>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, row: Row): void;
  row(model: string, id: string): Row | undefined;
  rows(model: string): Row[];
  after(model: string, op: string, fn: () => void): void;
};
const app = express().use(express.json()).use("/cold", coldRouter).use("/outreach", outreachRouter).use("/marketing", marketingRouter);

async function patch(path: string, body: Row): Promise<{ status: number; body: Row }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
    const res = await fetch(url, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Row };
  } finally {
    server.close();
  }
}

const EDIT = { waitDays: 2, subjectTemplate: "New subject", bodyTemplate: "<p>PRIVATE TEXT</p>", useAiOpener: false };

describe.each([
  ["cold", "coldSequence", "coldSequenceStep", "COLD_STEP_UPDATE"],
  ["outreach", "outreachSequence", "outreachStep", "OUTREACH_STEP_UPDATE"],
])("%s step", (path, sequence, step, action) => {
  const seed = (status: string) => {
    db.reset();
    db.seed(sequence, { id: "s", organizationId: "a", status, deletedAt: null });
    db.seed(step, { id: "st", sequenceId: "s", order: 1, kind: "EMAIL", waitDays: 3, subjectTemplate: "Old", bodyTemplate: "old" });
  };

  it.each(["DRAFT", "PAUSED"])("%s: changed, and the audit log says which fields, not the text", async (status) => {
    seed(status);
    const res = await patch(`/${path}/s/steps/st`, EDIT);
    expect(res).toMatchObject({ status: 200, body: { id: "st", order: 1, ...EDIT } });
    const audit = db.rows("auditLog");
    expect(audit).toMatchObject([{ action, actorId: "u", organizationId: "a", entityId: "st", metadata: { diff: { sequenceId: "s", changed: Object.keys(EDIT) } } }]);
    expect(JSON.stringify(audit)).not.toContain("PRIVATE");
  });

  it("without a change: saved, not \"not found\" (CAL-120)", async () => {
    seed("DRAFT");
    expect(await patch(`/${path}/s/steps/st`, {})).toMatchObject({ status: 200, body: { id: "st", subjectTemplate: "Old" } });
  });

  it.each(["RUNNING", "COMPLETED"])("%s: refused with the reason, nothing changed", async (status) => {
    seed(status);
    const res = await patch(`/${path}/s/steps/st`, EDIT);
    expect(res).toMatchObject({ status: 409, body: { error: "sequence_locked", explanation: expect.stringContaining("Pause the sequence first") } });
    expect(db.row(step, "st")).toMatchObject({ subjectTemplate: "Old", waitDays: 3 });
    expect(db.rows("auditLog")).toEqual([]);
  });

  it("one that starts between the check and the write: refused, nothing changed", async () => {
    seed("PAUSED");
    db.after(sequence, "findFirst", () => void (prisma as any)[sequence].update({ where: { id: "s" }, data: { status: "RUNNING" } }));
    expect(await patch(`/${path}/s/steps/st`, EDIT)).toMatchObject({ status: 409, body: { error: "sequence_locked" } });
    expect(db.row(step, "st")).toMatchObject({ subjectTemplate: "Old" });
    expect(db.rows("auditLog")).toEqual([]);
  });

  it("another customer's sequence: 404, nothing changed", async () => {
    seed("DRAFT");
    await (prisma as any)[sequence].update({ where: { id: "s" }, data: { organizationId: "b" } });
    expect((await patch(`/${path}/s/steps/st`, EDIT)).status).toBe(404);
    expect(db.row(step, "st")).toMatchObject({ subjectTemplate: "Old" });
  });

  it("an unknown step: 404 and no audit row", async () => {
    seed("DRAFT");
    expect((await patch(`/${path}/s/steps/other`, EDIT)).status).toBe(404);
    expect(db.rows("auditLog")).toEqual([]);
  });
});

describe("campaign", () => {
  const CHANGE = { subject: "New subject", htmlBody: "<p>PRIVATE TEXT</p>", replyTo: "jane@a.test", listIds: ["l2", "l2"] };
  const seed = (status: string) => {
    db.reset();
    db.seed("emailCampaign", { id: "c", organizationId: "a", status, deletedAt: null, subject: "Old", htmlBody: "old" });
    for (const id of ["l1", "l2"]) db.seed("emailRecipientList", { id, organizationId: "a", deletedAt: null });
    db.seed("emailRecipientList", { id: "other", organizationId: "b", deletedAt: null });
    db.seed("emailCampaignList", { id: "cl", campaignId: "c", listId: "l1" });
  };
  const lists = () => db.rows("emailCampaignList").map((r) => r.listId);

  it.each(["DRAFT", "SCHEDULED", "PAUSED"])("%s: text and lists change together, the status stays", async (status) => {
    seed(status);
    const res = await patch("/marketing/campaigns/c", CHANGE);
    expect(res).toMatchObject({ status: 200, body: { id: "c", subject: "New subject", status } });
    expect(lists()).toEqual(["l2"]);
    const audit = db.rows("auditLog");
    expect(audit).toMatchObject([{ action: "EMAIL_CAMPAIGN_UPDATE", organizationId: "a", metadata: { diff: { changed: Object.keys(CHANGE), lists: 1 } } }]);
    expect(JSON.stringify(audit)).not.toMatch(/PRIVATE|jane|New subject/);
  });

  it("without lists in the change, they stay", async () => {
    seed("DRAFT");
    expect((await patch("/marketing/campaigns/c", { subject: "New" })).status).toBe(200);
    expect(lists()).toEqual(["l1"]);
  });

  it.each(["SENDING", "SENT"])("%s: refused with the reason, nothing changed", async (status) => {
    seed(status);
    const res = await patch("/marketing/campaigns/c", CHANGE);
    expect(res).toMatchObject({ status: 409, body: { error: "campaign_locked", explanation: expect.stringContaining("Pause it first") } });
    expect(db.row("emailCampaign", "c")).toMatchObject({ subject: "Old" });
    expect(lists()).toEqual(["l1"]);
  });

  it("one that starts between the check and the write: refused, nothing changed", async () => {
    seed("SCHEDULED");
    db.after("emailCampaign", "findFirst", () => void (prisma as any).emailCampaign.update({ where: { id: "c" }, data: { status: "SENDING" } }));
    expect(await patch("/marketing/campaigns/c", CHANGE)).toMatchObject({ status: 409, body: { error: "campaign_locked" } });
    expect(db.row("emailCampaign", "c")).toMatchObject({ subject: "Old" });
    expect(lists()).toEqual(["l1"]);
    expect(db.rows("auditLog")).toEqual([]);
  });

  it("another customer's list: refused, nothing changed", async () => {
    seed("DRAFT");
    expect((await patch("/marketing/campaigns/c", { ...CHANGE, listIds: ["l2", "other"] })).status).toBe(404);
    expect(lists()).toEqual(["l1"]);
  });
});

it.each([
  ["emailRecipientList", "lists"],
  ["emailTemplate", "templates"],
  ["emailAutomation", "automations"],
])("%s: saving without a change works, another customer's is 404 (CAL-248)", async (model, path) => {
  db.reset();
  db.seed(model, { id: "own", organizationId: "a", deletedAt: null, name: "Old" });
  db.seed(model, { id: "other", organizationId: "b", deletedAt: null, name: "Old" });
  expect((await patch(`/marketing/${path}/own`, {})).status).toBe(200);
  expect((await patch(`/marketing/${path}/other`, {})).status).toBe(404);
  expect(db.rows(model).map((r) => r.name)).toEqual(["Old", "Old"]);
});

describe("a cold sequence's own settings (CAL-248)", () => {
  const seed = (status: string) => {
    db.reset();
    db.seed("coldSequence", { id: "s", organizationId: "a", status, deletedAt: null, name: "Old" });
  };

  it.each([[{ name: "New" }, "New"], [{}, "Old"]])("a draft with %j: saved", async (change, name) => {
    seed("DRAFT");
    expect(await patch("/cold/s", change)).toMatchObject({ status: 200, body: { id: "s", name } });
  });

  it("another customer's: 404, nothing changed", async () => {
    seed("DRAFT");
    db.seed("coldSequence", { id: "other", organizationId: "b", status: "DRAFT", deletedAt: null, name: "Theirs" });
    expect((await patch("/cold/other", { name: "New" })).status).toBe(404);
    expect(db.row("coldSequence", "other")!.name).toBe("Theirs");
  });

  it("one that starts between the check and the write: refused, nothing changed", async () => {
    seed("DRAFT");
    db.after("coldSequence", "findFirst", () => void (prisma as any).coldSequence.updateMany({ where: { id: "s" }, data: { status: "RUNNING" } }));
    expect((await patch("/cold/s", { name: "New" })).status).toBe(409);
    expect(db.row("coldSequence", "s")).toMatchObject({ name: "Old", status: "RUNNING" });
    expect(db.rows("auditLog")).toEqual([]);
  });
});
