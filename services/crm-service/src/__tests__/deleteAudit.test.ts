/** CAL-308 — a deleted deal or task leaves a row in the customer's audit log. */
import { beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import deals from "../routes/deals.js";
import tasks from "../routes/tasks.js";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: "a", role: "MEMBER" };
    next();
  },
}));
const db = prisma as unknown as { reset(): void; seed(m: string, ...r: object[]): void; rows(m: string): Record<string, any>[] };
beforeEach(() => db.reset());

it.each([["deal", "DEAL_DELETE", "Deal", deals], ["task", "TASK_DELETE", "Task", tasks]])("%s", async (model, action, entity, router) => {
  const { call } = await vi.importActual<any>("../../../../tests/_helpers/tenantDb");
  db.seed(model, { id: "mine", organizationId: "a", title: "SECRET" }, { id: "theirs", organizationId: "b" });
  for (const id of ["mine", "theirs", "nope"]) expect((await call(router, "DELETE", `/${id}`)).status).toBe(200);
  expect(db.rows("auditLog")).toEqual([expect.objectContaining({ action, entity, entityId: "mine", organizationId: "a", actorId: "u" })]);
  expect(JSON.stringify(db.rows("auditLog"))).not.toContain("SECRET");
  expect(db.rows(model).map((r) => r.id)).toEqual(["theirs"]);
});
