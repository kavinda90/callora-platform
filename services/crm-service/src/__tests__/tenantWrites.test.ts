/**
 * CAL-103: organisation A uses organisation B's IDs in crm-service.
 * Real routers; Prisma is the shared two-organisation fake.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

const h = vi.hoisted(() => ({ db: null as unknown }));

type Row = Record<string, unknown>;
interface Db {
  prisma: unknown;
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
}
interface Helper {
  createTenantDb(): Db;
  call(router: Router, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
}

vi.mock("@callora/shared", async () => {
  const helper = await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb");
  const db = helper.createTenantDb();
  h.db = db;
  return { prisma: db.prisma };
});
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { userId: "user-a", organizationId: "org-a", email: "a@a.test", role: "ADMIN" };
    next();
  },
}));
vi.mock("../services/ghlSync.js", () => ({ pushDeal: async () => {}, pushNote: async () => {} }));

import dealsRouter from "../routes/deals.js";
import tasksRouter from "../routes/tasks.js";
import notesRouter from "../routes/notes.js";
import contactsRouter from "../routes/contacts.js";

const call: Helper["call"] = async (...args) =>
  (await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb")).call(...args);
const db = h.db as Db;
const TABLES = ["deal", "task", "note", "contact", "lead", "user"];
const everything = () => TABLES.map((t) => db.rows(t));

beforeEach(() => {
  db.reset();
  for (const [org, o] of [["org-a", "a"], ["org-b", "b"]]) {
    db.seed("user", { id: `user-${o}`, organizationId: org, name: `User ${o}` });
    db.seed("contact", { id: `contact-${o}`, organizationId: org, businessName: `Business ${o}` });
    db.seed("lead", { id: `lead-${o}`, organizationId: org });
    db.seed("deal", { id: `deal-${o}`, organizationId: org, contactId: `contact-${o}`, title: o });
    db.seed("task", { id: `task-${o}`, organizationId: org, title: o });
  }
});

type Case = [string, Router, string, string, (id: string) => Row, string];

const writes: Case[] = [
  ["deal contact", dealsRouter, "POST", "/", (id) => ({ title: "t", contactId: id }), "contact"],
  ["deal assignee", dealsRouter, "POST", "/", (id) => ({ title: "t", contactId: "contact-a", assignedToId: id }), "user"],
  ["deal new assignee", dealsRouter, "PATCH", "/deal-a", (id) => ({ assignedToId: id }), "user"],
  ["task contact", tasksRouter, "POST", "/", (id) => ({ title: "t", contactId: id }), "contact"],
  ["task lead", tasksRouter, "POST", "/", (id) => ({ title: "t", leadId: id }), "lead"],
  ["task assignee", tasksRouter, "POST", "/", (id) => ({ title: "t", assignedToId: id }), "user"],
  ["task new assignee", tasksRouter, "PATCH", "/task-a", (id) => ({ assignedToId: id }), "user"],
  ["note contact", notesRouter, "POST", "/", (id) => ({ content: "c", contactId: id }), "contact"],
  ["note lead", notesRouter, "POST", "/", (id) => ({ content: "c", leadId: id }), "lead"],
];

describe.each(writes)("%s", (_name, router, method, path, body, kind) => {
  it("another organisation's ID is 404 like a missing one, and nothing changes", async () => {
    const before = everything();
    const theirs = await call(router, method, path, body(`${kind}-b`));
    const missing = await call(router, method, path, body("nope"));
    expect(theirs).toEqual({ status: 404, body: { error: "Not found" } });
    expect(missing).toEqual(theirs);
    expect(everything()).toEqual(before);
  });

  it.runIf(kind === "user")("someone removed from the caller's team is 404, and nothing changes (CAL-259)", async () => {
    db.seed("user", { id: "user-gone", organizationId: "org-a", name: "Gone", deletedAt: new Date() });
    const before = everything();
    expect(await call(router, method, path, body("user-gone"))).toEqual({ status: 404, body: { error: "Not found" } });
    expect(everything()).toEqual(before);
  });

  it("the caller's own ID works", async () => {
    const res = await call(router, method, path, body(`${kind}-a`));
    expect(res.status).toBe(method === "POST" ? 201 : 200);
    const saved = JSON.stringify([db.rows("deal"), db.rows("task"), db.rows("note")]);
    expect(saved).toContain(`${kind}-a`);
  });
});

describe.each([
  ["deal", dealsRouter],
  ["task", tasksRouter],
])("PATCH a %s by ID", (kind, router) => {
  it("another organisation's is 404 and unchanged", async () => {
    const before = everything();
    const theirs = await call(router, "PATCH", `/${kind}-b`, { title: "changed" });
    expect(theirs).toEqual({ status: 404, body: { error: "Not found" } });
    expect(await call(router, "PATCH", "/nope", { title: "changed" })).toEqual(theirs);
    expect(everything()).toEqual(before);
  });

  it("without a change: the caller's own is saved, another organisation's is still 404 (CAL-120)", async () => {
    expect((await call(router, "PATCH", `/${kind}-a`, {})).status).toBe(200);
    expect(db.row(kind, `${kind}-a`)).toMatchObject({ title: "a" });
    const before = everything();
    expect((await call(router, "PATCH", `/${kind}-b`, {})).status).toBe(404);
    expect(everything()).toEqual(before);
  });

  it("an unchanged assignee who has left the team doesn't stop the change (CAL-259)", async () => {
    db.seed("user", { id: "user-gone", organizationId: "org-a", name: "Gone", deletedAt: new Date() });
    db.seed(kind, { id: "theirs", organizationId: "org-a", contactId: "contact-a", title: "a", assignedToId: "user-gone" });
    const res = await call(router, "PATCH", "/theirs", { title: "changed", assignedToId: "user-gone" });
    expect(res.status).toBe(200);
    expect(db.row(kind, "theirs")).toMatchObject({ title: "changed", assignedToId: "user-gone" });
  });

  it("the caller's own changes", async () => {
    const res = await call(router, "PATCH", `/${kind}-a`, { title: "changed" });
    expect(res).toEqual({ status: 200, body: { success: true } });
    expect(db.row(kind, `${kind}-a`)?.title).toBe("changed");
  });
});

it("an update operation in place of an ID is refused", async () => {
  const res = await call(dealsRouter, "PATCH", "/deal-a", { assignedToId: { set: "user-b" } });
  expect(res.status).toBe(404);
  expect(db.row("deal", "deal-a")?.assignedToId).toBeUndefined();
});

it("a deal without an assignee is still accepted", async () => {
  const res = await call(dealsRouter, "POST", "/", { title: "t", contactId: "contact-a", assignedToId: null });
  expect(res.status).toBe(201);
});

it("a contact doesn't show rows another organisation attached to it", async () => {
  for (const model of ["lead", "deal", "task", "note"]) {
    db.seed(model, { id: `stray-${model}`, organizationId: "org-b", contactId: "contact-a" });
  }
  const res = await call(contactsRouter, "GET", "/contact-a");
  expect(res.status).toBe(200);
  expect(JSON.stringify(res.body)).not.toContain("stray-");
  expect(JSON.stringify(res.body)).toContain("deal-a");
});
