/** CAL-299: an admin takes off a do-not-call mark that only the AI made. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";

const h = vi.hoisted(() => ({ role: "ADMIN" }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../middleware/requireAuth.js", async (original) => ({
  ...(await original<object>()),
  authenticate: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user: unknown }).user = { userId: "u", organizationId: "a", role: h.role };
    next();
  },
}));
vi.mock("../services/calendarSync.js", () => ({ buildAuthorizeUrl: vi.fn(), exchangeCodeForTokens: vi.fn() }));

import { prisma } from "@callora/shared";
import router from "../routes/callConfig";

type Row = Record<string, unknown>;
const db = prisma as unknown as {
  reset(): void; seed(model: string, row: Row): void; rows(model: string): Row[]; row(model: string, id: string): Row | undefined;
  snapshot(): object; failOnce(model: string, op: string, error?: Error): void;
  after(model: string, op: string, fn: () => unknown): void; lead: { update(args: object): Promise<Row> };
};
const app = express().use(express.json(), router);
app.use((_err: unknown, _req: Request, res: Response, _next: NextFunction) => void res.status(500).json({}));

async function send(method: string, path: string): Promise<{ status: number; body: any }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}
const list = async () => (await send("GET", "/ai-opt-outs")).body.items;
const undo = (id = "l") => send("POST", `/ai-opt-outs/${id}/undo`);

const AT = new Date("2026-12-30T10:00:00Z");
const MARK = { doNotCall: true, doNotCallReason: "hard_stop:ai_opt_out", doNotCallAt: AT, status: "DO_NOT_CALL", deletedAt: null };
function seedLead(id: string, transcript: string | null, more: Row = {}, call: Row = {}) {
  db.seed("lead", { id, organizationId: "a", businessName: `Biz ${id}`, phone: "4155550100", nextCallAt: AT, followUpAt: AT, ...MARK, ...more });
  db.seed("callLog", { id: `c-${id}`, leadId: id, status: "COMPLETED", createdAt: AT, transcript, ...call });
}
const UNCLEAR = "AI: Hello\nUser: Laat me met rust";

beforeEach(() => {
  h.role = "ADMIN";
  db.reset();
});

it("shows what they said, and an admin takes the mark off, with a record and no new call planned", async () => {
  seedLead("l", UNCLEAR);
  expect(await list()).toEqual([
    { id: "l", businessName: "Biz l", phone: "4155550100", markedAt: AT.toISOString(), said: "Laat me met rust", keptBecause: null },
  ]);
  expect(await undo()).toEqual({ status: 200, body: { ok: true } });
  expect(db.row("lead", "l")).toMatchObject({
    doNotCall: false, doNotCallReason: null, doNotCallAt: null, status: "CALLED", nextCallAt: null, followUpAt: null,
  });
  expect(db.rows("auditLog")).toEqual([expect.objectContaining({ action: "AI_OPT_OUT_UNDONE", entity: "Lead", entityId: "l", actorId: "u", organizationId: "a" })]);
  expect(JSON.stringify(db.rows("auditLog"))).not.toMatch(/4155550100|rust/);
  expect(await list()).toEqual([]);
  expect((await undo()).status).toBe(404);
});

describe("the mark stays", () => {
  const stays = async (why: RegExp) => {
    const before = db.snapshot();
    expect((await list())[0].keptBecause).toMatch(why);
    expect(await undo()).toMatchObject({ status: 409, body: { explanation: expect.stringMatching(why) } });
    expect(db.snapshot()).toEqual(before);
  };

  it.each(["Stop calling me", "take my number off your list", "Enlevez-moi de votre liste", "We don't email quotes, don't text this number"])(
    "they asked in their own words, clearly or perhaps: %s", async (words) => {
      seedLead("l", `AI: Hello\nUser: ${words}`);
      await stays(/own words/);
    });

  it("they asked in an earlier call", async () => {
    seedLead("l", UNCLEAR);
    db.seed("callLog", { id: "c0", leadId: "l", status: "COMPLETED", createdAt: new Date(0), transcript: "User: remove me" });
    await stays(/own words/);
  });

  it.each([["no transcript", null, {}], ["only the AI spoke", "AI: Hello", {}], ["the call isn't over", UNCLEAR, { status: "IN_PROGRESS" }]])(
    "%s", async (_what, transcript, call) => {
      seedLead("l", transcript, {}, call);
      await stays(/don't have/);
    });

  it("the number is on the shared list", async () => {
    seedLead("l", UNCLEAR);
    db.seed("dncEntry", { id: "d", phoneE164: "+14155550100", source: "ftc" });
    await stays(/all of Callora/);
  });
});

it.each([["a person's own words", { doNotCallReason: "hard_stop:stop_calling" }], ["another customer's lead", { organizationId: "b" }]])(
  "not shown and not undone: %s", async (_what, more) => {
    seedLead("l", UNCLEAR, more);
    expect(await list()).toEqual([]);
    expect((await undo()).status).toBe(404);
    expect(db.row("lead", "l")!.doNotCall).toBe(true);
  });

it.each(["MEMBER", "VIEWER"])("a %s sees it, but can't undo it", async (role) => {
  seedLead("l", UNCLEAR);
  h.role = role;
  expect(await list()).toHaveLength(1);
  expect((await undo()).status).toBe(403);
  expect(db.row("lead", "l")!.doNotCall).toBe(true);
});

it("marked again meanwhile: the new mark wins", async () => {
  seedLead("l", UNCLEAR);
  db.after("dncEntry", "findMany", () => db.lead.update({ where: { id: "l" }, data: { doNotCallReason: "hard_stop:stop_calling" } }));
  expect((await undo()).status).toBe(404);
  expect(db.row("lead", "l")!.doNotCall).toBe(true);
});
