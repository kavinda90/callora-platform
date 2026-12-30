/**
 * CAL-055 — GET /api/compliance/suppressions lists the caller's own rows only,
 * and DELETE /suppressions/:id stays tenant-scoped.
 */
import { describe, it, expect, vi, beforeEach, afterAll, beforeAll } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";
import { createSuppressionDb, type SuppressionRow } from "./helpers/fakeSuppressionDb";

const session = vi.hoisted(() => ({ user: {} as Record<string, unknown> }));
const prismaMock = vi.hoisted(() => ({
  emailSuppression: {} as Record<string, unknown>,
  auditLog: { create: vi.fn(async () => ({})) },
  $transaction: (steps: Promise<unknown>[]) => Promise.all(steps),
}));

vi.mock("@callora/shared", async () => ({ ...(await (await import("./helpers/realPhone")).realPhone()), prisma: prismaMock }));
// The route's own organizationId guard can only be reached with the JWT
// middleware replaced; `session.user` is what it would have put on the request.
vi.mock("../middleware/requireAuth.js", async (original) => ({
  ...(await original<object>()),
  authenticate: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user: unknown }).user = session.user;
    next();
  },
}));

import complianceRouter from "../routes/compliance";

const db = createSuppressionDb();
const findMany = vi.fn(db.delegate.findMany);
const findFirst = vi.fn(db.delegate.findFirst);
const remove = vi.fn(db.delegate.delete);
Object.assign(prismaMock.emailSuppression, { findMany, findFirst, delete: remove });

function row(
  id: string,
  organizationId: string | null,
  email: string,
  reason: string,
  day: number
): SuppressionRow {
  return {
    id,
    organizationId,
    email,
    reason,
    source: `src-${reason.toLowerCase()}`,
    createdAt: new Date(Date.UTC(2026, 10, day)),
  };
}

// Org A, org B and global rows, interleaved by date.
const A_ROWS = [
  row("sup_a_5", "org-a", "newest@a-one.example", "MANUAL", 25),
  row("sup_a_4", "org-a", "carol.jones@a-two.example", "COMPLAINED", 21),
  row("sup_a_3", "org-a", "bounce@a-three.example", "BOUNCED", 17),
  row("sup_a_2", "org-a", "ab@a-four.example", "COMPLAINED", 13),
  row("sup_a_1", "org-a", "oldest@a-five.example", "UNSUBSCRIBED", 9),
];
const FOREIGN_ROWS = [
  row("sup_g_bounced", null, "victor@global-bounce.example", "BOUNCED", 27),
  row("sup_b_manual", "org-b", "bella@orgb-manual.example", "MANUAL", 23),
  row("sup_g_complained", null, "wanda@global-complaint.example", "COMPLAINED", 19),
  row("sup_b_complained", "org-b", "boris@orgb-complaint.example", "COMPLAINED", 15),
  row("sup_g_unsub", null, "xavier@global-unsub.example", "UNSUBSCRIBED", 11),
  row("sup_g_manual", null, "yara@global-manual.example", "MANUAL", 5),
];
const ALL_ROWS = [...FOREIGN_ROWS, ...A_ROWS];
const A_IDS_NEWEST_FIRST = ["sup_a_5", "sup_a_4", "sup_a_3", "sup_a_2", "sup_a_1"];

interface Item {
  id: string;
  email: string;
  organizationScope: string;
}
interface Page {
  items: Item[];
  nextCursor: string | null;
}

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use("/api/compliance", complianceRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/compliance/suppressions`;
});
afterAll(() => {
  server.close();
});

beforeEach(() => {
  session.user = { userId: "user-a", organizationId: "org-a", email: "a@a.example", role: "ADMIN" };
  db.reset(ALL_ROWS);
  findMany.mockClear();
  findFirst.mockClear();
  remove.mockClear();
  prismaMock.auditLog.create.mockClear();
});

async function list(query = "") {
  const res = await fetch(`${base}${query}`);
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Page };
}

async function walk(limit: number): Promise<Page[]> {
  const pages: Page[] = [];
  let cursor: string | null = null;
  do {
    const res = await list(`?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
    expect(res.status).toBe(200);
    expectNothingForeign(res.text);
    pages.push(res.body);
    cursor = res.body.nextCursor;
  } while (cursor && pages.length <= ALL_ROWS.length);
  return pages;
}

/** No other tenant's row id, address or domain (which survives masking). */
function expectNothingForeign(text: string, foreign: SuppressionRow[] = FOREIGN_ROWS) {
  for (const r of foreign) {
    expect(text).not.toContain(r.id);
    expect(text).not.toContain(r.email);
    expect(text).not.toContain(r.email.split("@")[1]);
  }
}

describe("fake Prisma matches the measured behaviour", () => {
  const orderBy = [{ createdAt: "desc" as const }, { id: "desc" as const }];
  const page = (id: string) =>
    db.delegate.findMany({ where: { organizationId: "org-a" }, orderBy, skip: 1, cursor: { id } });

  it("positions on a cursor row that `where` excludes", async () => {
    // Skips the first matching row after the excluded cursor, like OFFSET 1.
    expect((await page("sup_b_manual")).map((r) => r.id)).toEqual(["sup_a_3", "sup_a_2", "sup_a_1"]);
    expect(await page("no-such-id")).toEqual([]);
  });

  it("treats an undefined where value as no filter", async () => {
    const rows = await db.delegate.findMany({ where: { organizationId: undefined } });
    expect(rows).toHaveLength(ALL_ROWS.length);
  });
});

describe("criterion 1: only the caller's rows are listed", () => {
  it("returns no global or org B id or address, full or masked", async () => {
    const res = await list();
    expect(res.status).toBe(200);
    expect(res.body.items.map((i) => i.id)).toEqual(A_IDS_NEWEST_FIRST);
    expect(res.body.nextCursor).toBeNull();
    expectNothingForeign(res.text);
  });

  it("gives org B its own rows and none of org A's or the global ones", async () => {
    session.user = { ...session.user, organizationId: "org-b" };
    const res = await list();
    expect(res.body.items.map((i) => i.id)).toEqual(["sup_b_manual", "sup_b_complained"]);
    expectNothingForeign(
      res.text,
      ALL_ROWS.filter((r) => r.organizationId !== "org-b")
    );
  });

  it("ignores an organizationId supplied in the query or headers", async () => {
    const res = await fetch(`${base}?organizationId=org-b`, {
      headers: { "x-organization-id": "org-b" },
    });
    const text = await res.text();
    expect((JSON.parse(text) as Page).items.map((i) => i.id)).toEqual(A_IDS_NEWEST_FIRST);
    expectNothingForeign(text);
  });

  it("returns an empty list to a tenant with no rows, even though global rows exist", async () => {
    session.user = { ...session.user, organizationId: "org-empty" };
    expect((await list()).body).toEqual({ items: [], nextCursor: null });
  });
});

describe("criterion 2: own rows keep their shape", () => {
  it("has the same fields, TENANT scope, newest first, and masks only COMPLAINED", async () => {
    const emails: Record<string, string> = {
      sup_a_5: "newest@a-one.example",
      sup_a_4: "c***s@a-two.example",
      sup_a_3: "bounce@a-three.example",
      sup_a_2: "**@a-four.example",
      sup_a_1: "oldest@a-five.example",
    };
    const res = await list();
    expect(res.body.items).toStrictEqual(
      A_ROWS.map((r) => ({
        id: r.id,
        email: emails[r.id],
        reason: r.reason,
        source: r.source,
        organizationScope: "TENANT",
        createdAt: r.createdAt.toISOString(),
      }))
    );
    expect(res.text).not.toContain("carol.jones");
    expect(res.text).not.toContain("ab@a-four");
  });
});

describe("criterion 3: the filter is part of the query", () => {
  it("fills every page but the last and returns each row once", async () => {
    const pages = await walk(2);
    expect(pages.map((p) => p.items.map((i) => i.id))).toEqual([
      ["sup_a_5", "sup_a_4"],
      ["sup_a_3", "sup_a_2"],
      ["sup_a_1"],
    ]);
    expect(pages.map((p) => p.nextCursor)).toEqual(["sup_a_4", "sup_a_2", null]);
  });

  it("ends with a null cursor when the last page is exactly full", async () => {
    db.reset(ALL_ROWS.filter((r) => r.id !== "sup_a_1"));
    const pages = await walk(2);
    expect(pages.map((p) => p.items.length)).toEqual([2, 2]);
    expect(pages[1].nextCursor).toBeNull();
  });

  describe("own rows sharing one createdAt", () => {
    const tied = ["sup_t_1", "sup_t_2", "sup_t_3", "sup_t_4", "sup_t_5"].map((id) =>
      row(id, "org-a", `${id}@a-tied.example`, "MANUAL", 15)
    );

    it.each([1, 2, 3, 4])("are each returned exactly once at limit=%i", async (limit) => {
      db.reset([...FOREIGN_ROWS, ...tied, A_ROWS[0], A_ROWS[4]]);
      const pages = await walk(limit);
      const ids = pages.flatMap((p) => p.items.map((i) => i.id));
      expect(ids).toEqual(["sup_a_5", "sup_t_5", "sup_t_4", "sup_t_3", "sup_t_2", "sup_t_1", "sup_a_1"]);
      for (const p of pages.slice(0, -1)) expect(p.items).toHaveLength(limit);
    });
  });
});

describe("criterion 4: a cursor that is not the caller's", () => {
  it.each(FOREIGN_ROWS.map((r) => r.id))(
    "answers %s exactly as it answers an unknown id",
    async (id) => {
      const unknown = await list("?limit=2&cursor=no-such-id");
      const foreign = await list(`?limit=2&cursor=${id}`);
      expect({ status: foreign.status, text: foreign.text }).toEqual({
        status: unknown.status,
        text: unknown.text,
      });
      expect(foreign.status).toBe(200);
      expect(foreign.body).toEqual({ items: [], nextCursor: null });
    }
  );

  it("does not tell them apart at the default limit either", async () => {
    const [unknown, other, global] = await Promise.all(
      ["no-such-id", "sup_b_manual", "sup_g_bounced"].map((id) => list(`?cursor=${id}`))
    );
    expect(other.text).toBe(unknown.text);
    expect(global.text).toBe(unknown.text);
  });

  it.each([
    ["two cursors, own first", "?cursor=sup_a_4&cursor=sup_b_manual"],
    ["two cursors, foreign first", "?cursor=sup_b_manual&cursor=sup_a_4"],
    ["two foreign cursors", "?cursor=sup_g_bounced&cursor=sup_b_manual"],
    ["an object cursor", "?cursor[id]=sup_b_manual"],
    ["an empty cursor", "?cursor="],
  ])("treats %s as no cursor", async (_name, query) => {
    const first = await list("?limit=2");
    const res = await list(`${query}&limit=2`);
    expect(res.status).toBe(200);
    expect(res.text).toBe(first.text);
    expectNothingForeign(res.text);
    expect(findFirst).not.toHaveBeenCalled();
  });
});

describe("criterion 5: no organizationId on the authenticated user", () => {
  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["null", null],
    ["a number", 42],
    ["an object", { not: "org-b" }],
  ])("answers 401 and runs no query when it is %s", async (_name, organizationId) => {
    session.user = { userId: "user-a", organizationId };
    for (const query of ["", "?cursor=sup_b_manual"]) {
      const res = await list(query);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: "Unauthorized" });
    }
    expect(findMany).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
  });
});

describe("criterion 6: DELETE /suppressions/:id", () => {
  const del = (id: string) => fetch(`${base}/${id}`, { method: "DELETE" });

  it.each(FOREIGN_ROWS.map((r) => r.id))("answers 404 for %s and deletes nothing", async (id) => {
    const res = await del(id);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Suppression not found" });
    expect(remove).not.toHaveBeenCalled();
    expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
    expect(db.ids()).toContain(id);
  });

  it("removes the caller's own MANUAL row and nothing else", async () => {
    const res = await del("sup_a_5");
    expect(res.status).toBe(204);
    expect(db.ids()).toEqual(ALL_ROWS.map((r) => r.id).filter((id) => id !== "sup_a_5").sort());
    expect(prismaMock.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it.each(["sup_a_4", "sup_a_3", "sup_a_1"])("keeps the policy-locked own row %s", async (id) => {
    const res = await del(id);
    expect(res.status).toBe(409);
    expect(db.ids()).toContain(id);
    expect(remove).not.toHaveBeenCalled();
  });

  it("keeps a row that a complaint locked after it was read (CAL-066)", async () => {
    findFirst.mockResolvedValueOnce({ ...A_ROWS[1], reason: "MANUAL" });
    expect((await del("sup_a_4")).status).toBe(404);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(db.ids()).toContain("sup_a_4");
  });
});
