/** CAL-103: a coaching digest can't be generated for another organisation's user. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

const h = vi.hoisted(() => ({
  db: null as unknown,
  generateDigest: vi.fn(async (_args: unknown) => ({ digestId: "d", status: "SKIPPED" })),
}));

interface Db {
  prisma: unknown;
  seed(model: string, ...rows: Record<string, unknown>[]): void;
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
vi.mock("../services/coachingAnalyzer.js", () => ({ generateDigest: h.generateDigest }));

import router from "../routes/coaching.js";

const call: Helper["call"] = async (...args) =>
  (await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb")).call(...args);
const db = h.db as Db;
db.seed(
  "user",
  { id: "user-a2", organizationId: "org-a" },
  { id: "user-b", organizationId: "org-b" },
);

beforeEach(() => h.generateDigest.mockClear());

describe("POST /generate", () => {
  it("another organisation's user is 404 like a missing one, and no digest is made", async () => {
    const theirs = await call(router, "POST", "/generate", { userId: "user-b" });
    expect(theirs).toEqual({ status: 404, body: { error: "not_found" } });
    expect(await call(router, "POST", "/generate", { userId: "nope" })).toEqual(theirs);
    expect(h.generateDigest).not.toHaveBeenCalled();
  });

  it.each([["user-a2"], ["user-a"], [null]])("works for %s", async (userId) => {
    const res = await call(router, "POST", "/generate", { userId });
    expect(res.status).toBe(200);
    expect(h.generateDigest).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org-a", userId }));
  });
});
