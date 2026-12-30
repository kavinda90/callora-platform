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

const AT = new Date(Date.now() - 2 * 60 * 60_000);
const MARK = { doNotCall: true, doNotCallReason: "hard_stop:ai_opt_out", doNotCallAt: AT, status: "DO_NOT_CALL", deletedAt: null };
function seedLead(id: string, transcript: string | null, more: Row = {}, call: Row = {}) {
  db.seed("lead", { id, organizationId: "a", businessName: `Biz ${id}`, phone: "4155550100", nextCallAt: AT, followUpAt: AT, ...MARK, ...more });
  db.seed("callLog", { id: `c-${id}`, leadId: id, status: "COMPLETED", createdAt: AT, transcript, ...call });
}
const MISHEARD = "AI: Hello\nUser: Can you hold on, my other phone is ringing";

beforeEach(() => {
  h.role = "ADMIN";
  db.reset();
});

it("shows what they said, and an admin takes the mark off, with a record and no new call planned", async () => {
  seedLead("l", MISHEARD, {}, { summary: "They were busy." });
  expect(await list()).toEqual([
    {
      id: "l", businessName: "Biz l", phone: "4155550100", markedAt: AT.toISOString(), keptBecause: null,
      conversation: MISHEARD, shortened: false, summary: "They were busy.",
    },
  ]);
  expect(await undo()).toEqual({ status: 200, body: { ok: true } });
  expect(db.row("lead", "l")).toMatchObject({
    doNotCall: false, doNotCallReason: null, doNotCallAt: null, status: "CALLED", nextCallAt: null, followUpAt: null,
  });
  expect(db.rows("auditLog")).toEqual([expect.objectContaining({ action: "AI_OPT_OUT_UNDONE", entity: "Lead", entityId: "l", actorId: "u", organizationId: "a" })]);
  expect(JSON.stringify(db.rows("auditLog"))).not.toMatch(/4155550100|ringing/);
  expect(await list()).toEqual([]);
  expect((await undo()).status).toBe(404);
});

it("shows the question with its answer, and the end of a long conversation", async () => {
  const end = "AI: Should I take you off our list?\nUser: Yes, please.";
  seedLead("l", `AI: ${"x".repeat(9_000)}\nUser: Hm\n${end}`);
  const [item] = await list();
  expect(item.shortened).toBe(true);
  expect(item.conversation.endsWith(end)).toBe(true);
});

// A named limit: our words don't cover Dutch, so an admin has to read it (D-036).
it("leaves a request in a language we don't know to the admin", async () => {
  seedLead("l", "AI: Hello\nUser: Laat me met rust");
  expect((await list())[0]).toMatchObject({ keptBecause: null, conversation: expect.stringContaining("Laat me met rust") });
});

it("doesn't show our own outreach tag as a summary", async () => {
  seedLead("l", MISHEARD, {}, { summary: "__outreach_recipient__:r1\nprompt: x" });
  expect((await list())[0].summary).toBeNull();
});

it("says when there are more than it shows", async () => {
  for (let i = 0; i < 100; i++) seedLead(`l${i}`, MISHEARD);
  expect((await send("GET", "/ai-opt-outs")).body).toMatchObject({ more: false, items: { length: 100 } });
  seedLead("l100", MISHEARD);
  expect((await send("GET", "/ai-opt-outs")).body).toMatchObject({ more: true, items: { length: 100 } });
});

it("two leads with one number: each mark is its own", async () => {
  seedLead("l", MISHEARD);
  seedLead("l2", MISHEARD);
  expect((await undo()).status).toBe(200);
  expect(db.row("lead", "l2")!.doNotCall).toBe(true);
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
    seedLead("l", MISHEARD);
    db.seed("callLog", { id: "c0", leadId: "l", status: "COMPLETED", createdAt: new Date(0), transcript: "User: remove me" });
    await stays(/own words/);
  });

  it.each([["no transcript", null, {}], ["only the AI spoke", "AI: Hello", {}], ["the words were erased", "[REDACTED]", {}], ["the call isn't over", MISHEARD, { status: "IN_PROGRESS" }]])(
    "%s", async (_what, transcript, call) => {
      seedLead("l", transcript, {}, call);
      await stays(/don't have/);
    });

  it("the call was less than an hour ago", async () => {
    seedLead("l", MISHEARD, { doNotCallAt: new Date(Date.now() - 50 * 60_000) });
    await stays(/an hour after/);
  });

  it("the number is on the shared list", async () => {
    seedLead("l", MISHEARD);
    db.seed("dncEntry", { id: "d", phoneE164: "+14155550100", source: "ftc" });
    await stays(/all of Callora/);
  });
});

it.each([["a person's own words", { doNotCallReason: "hard_stop:stop_calling" }], ["another customer's lead", { organizationId: "b" }]])(
  "not shown and not undone: %s", async (_what, more) => {
    seedLead("l", MISHEARD, more);
    expect(await list()).toEqual([]);
    expect((await undo()).status).toBe(404);
    expect(db.row("lead", "l")!.doNotCall).toBe(true);
  });

it.each(["MEMBER", "VIEWER"])("a %s sees it, but can't undo it", async (role) => {
  seedLead("l", MISHEARD);
  h.role = role;
  expect(await list()).toHaveLength(1);
  expect((await undo()).status).toBe(403);
  expect(db.row("lead", "l")!.doNotCall).toBe(true);
});

it("marked again meanwhile: the new mark wins", async () => {
  seedLead("l", MISHEARD);
  db.after("dncEntry", "findMany", () => db.lead.update({ where: { id: "l" }, data: { doNotCallReason: "hard_stop:stop_calling" } }));
  expect((await undo()).status).toBe(404);
  expect(db.row("lead", "l")!.doNotCall).toBe(true);
});

it("without a record nothing changes", async () => {
  seedLead("l", MISHEARD);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  db.failOnce("auditLog", "create", new Error("down"));
  expect((await undo()).status).toBe(500);
  expect(db.row("lead", "l")!.doNotCall).toBe(true);
});
