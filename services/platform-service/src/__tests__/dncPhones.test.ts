/**
 * CAL-097: the platform do-not-call list takes a number however it is typed, and
 * adding it again can only make the block last longer. Real routes and session
 * check on a fake database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { PHONE_PROBLEMS, prisma } from "@callora/shared";

vi.hoisted(() => {
  process.env.PLATFORM_JWT_SECRET = "platform-test-secret-platform-test-secret";
});
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));

type Row = Record<string, any>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  failOnce(model: string, op: string, error?: Error): void;
  after(model: string, op: string, fn: () => void): void;
  $transaction: (run: any) => Promise<unknown>;
};
const PHONE = "+14155550101";
const PAST = new Date("2020-01-01T00:00:00Z");
const SOON = new Date(Date.now() + 86_400_000);
const LATER = new Date(Date.now() + 5 * 86_400_000);

let server: Server;
let base = "";
beforeAll(async () => {
  const { default: dnc } = await import("../routes/dnc.js");
  const app = express();
  app.use(express.json());
  app.use("/dnc", dnc);
  await new Promise<void>((ok) => (server = app.listen(0, "127.0.0.1", ok)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((ok) => server.close(ok)));
beforeEach(() => {
  db.reset();
  db.seed("platformUser", { id: "p1", email: "p@example.com", isSuperAdmin: true });
});

async function remove(phone: string) {
  const token = jwt.sign({ id: "p1", email: "p@example.com" }, process.env.PLATFORM_JWT_SECRET!);
  const res = await fetch(`${base}/dnc/${encodeURIComponent(phone)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
  return res.status;
}
async function add(phoneE164: unknown, more: Row = {}, login = true) {
  const token = jwt.sign({ id: "p1", email: "p@example.com" }, process.env.PLATFORM_JWT_SECRET!);
  const res = await fetch(`${base}/dnc`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(login ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ phoneE164, source: "manual", ...more }),
  });
  return { status: res.status, body: (await res.json()) as Row };
}
const existing = (expiresAt: Date | null) =>
  db.seed("dncEntry", { id: "old", phoneE164: PHONE, source: "spoken", addedAt: PAST, expiresAt });
const audits = () => db.rows("auditLog").map((a) => [a.action, a.target]);

describe("POST /dnc", () => {
  it.each(["+14155550101", "(415) 555-0101", "415-555-0101 mobile", "0014155550101"])(
    "stores %s as the number it means",
    async (typed) => {
      const res = await add(typed);
      expect(res).toMatchObject({ status: 201, body: { phoneE164: PHONE, readAs: PHONE } });
      expect(db.rows("dncEntry")).toMatchObject([{ phoneE164: PHONE, source: "manual", expiresAt: null }]);
      expect(audits()).toEqual([["dnc_added", PHONE]]);
    }
  );

  it.each([
    ["020 7946 0958", "no_country_code"],
    ["x", "not_a_number"],
    ["", "empty"],
  ] as const)("refuses %j with the reason", async (typed, problem) => {
    const res = await add(typed);
    expect(res).toMatchObject({ status: 400, body: { explanation: PHONE_PROBLEMS[problem] } });
    expect(db.rows("dncEntry")).toEqual([]);
  });

  it("refuses an expiry that has passed: it would block nothing", async () => {
    expect((await add(PHONE, { expiresAt: PAST.toISOString() })).status).toBe(400);
    expect(db.rows("dncEntry")).toEqual([]);
  });

  it.each([
    ["an expired entry, for good", PAST, undefined, null],
    ["an entry that will expire, for good", SOON, undefined, null],
    ["an entry that ends sooner", SOON, LATER, LATER],
  ])("extends %s, and keeps its source and date", async (_name, before, wanted, after) => {
    existing(before);
    const res = await add("(415) 555-0101", { expiresAt: wanted?.toISOString() });
    expect(res.status).toBe(200);
    expect(db.rows("dncEntry")).toMatchObject([{ id: "old", source: "spoken", addedAt: PAST, expiresAt: after }]);
    expect(audits()).toEqual([["dnc_extended", PHONE]]);
  });

  it.each([
    ["for good, and the new one would end", null, SOON],
    ["for good, twice", null, undefined],
    ["for longer than the new one", LATER, SOON],
  ])("never shortens an entry that blocks %s", async (_name, before, wanted) => {
    existing(before);
    const res = await add(PHONE, { expiresAt: wanted?.toISOString() });
    expect(res).toMatchObject({ status: 409, body: { explanation: "This number is already on the list." } });
    expect(db.rows("dncEntry")[0].expiresAt).toEqual(before);
    expect(audits()).toEqual([]);
  });

  it("doesn't say that a number is blocked if saving failed, and logs no number", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.failOnce("dncEntry", "createMany", new Error(`cannot write ${PHONE}`));
    expect((await add(PHONE)).status).toBe(500);
    expect(JSON.stringify(log.mock.calls)).not.toContain("4155550101");
    log.mockRestore();
  });

  it("blocks and names both numbers of a text that can mean two", async () => {
    const res = await add("+49 30 1234 ext 5", { source: "complaint", expiresAt: SOON.toISOString() });
    const stored = db.rows("dncEntry").map((e) => e.phoneE164);
    expect(stored).toHaveLength(2);
    expect([...res.body.blocked].sort()).toEqual(stored);
    expect(audits()).toEqual(stored.map((phone) => ["dnc_added", phone]));
    expect(db.rows("auditLog")[0].metadata).toEqual({ source: "complaint", expiresAt: SOON.toISOString() });
  });

  it("adds the number if its entry is deleted meanwhile", async () => {
    existing(null);
    const client = prisma as any;
    db.after("dncEntry", "updateMany", () => void client.dncEntry.delete({ where: { id: "old" } }));
    expect((await add(PHONE)).status).toBe(201);
    expect(db.rows("dncEntry")).toMatchObject([{ phoneE164: PHONE, source: "manual" }]);
  });

  it("blocks for good if a permanent entry is replaced meanwhile by one that ends", async () => {
    existing(null);
    const client = prisma as any;
    db.after("dncEntry", "updateMany", () => {
      void client.dncEntry.updateMany({ where: { id: "old" }, data: { expiresAt: SOON } });
    });
    expect((await add(PHONE)).status).toBe(200);
    expect(db.rows("dncEntry")[0].expiresAt).toBeNull();
  });

  it.each(["add", "remove"])("doesn't %s without an audit row, in one transaction", async (what) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const transaction = vi.spyOn(db, "$transaction");
    if (what === "remove") existing(null);
    db.failOnce("auditLog", "create");
    expect(what === "add" ? (await add(PHONE)).status : await remove(PHONE)).toBe(500);
    expect(transaction).toHaveBeenCalledTimes(1);
    transaction.mockRestore();
    log.mockRestore();
  });

  it("removes an entry and keeps its proof in the audit log", async () => {
    existing(null);
    expect(await remove(PHONE)).toBe(200);
    expect(db.rows("dncEntry")).toEqual([]);
    expect(db.rows("auditLog")).toMatchObject([
      { action: "dnc_removed", actorId: "p1", target: PHONE, metadata: { source: "spoken", addedAt: PAST } },
    ]);
    expect(await remove(PHONE)).toBe(404);
  });

  it("needs a platform login", async () => {
    expect((await add(PHONE, {}, false)).status).toBe(401);
    expect(db.rows("dncEntry")).toEqual([]);
  });
});
