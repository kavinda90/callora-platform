/** CAL-278 — a change of the AI caller leaves a row in the customer's audit log. */
import { beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import router from "../routes/settings.js";

const h = vi.hoisted(() => ({ operator: false }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: "a", role: "ADMIN", ...(h.operator && { impersonatedBy: "op" }) };
    next();
  },
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

type Row = Record<string, any>;
const db = prisma as unknown as { reset(): void; seed(m: string, ...r: Row[]): void; rows(m: string): Row[]; failOnce(m: string, op: string, e?: Error): void };
const patch = async (path: string, body: Row): Promise<{ status: number }> =>
  (await vi.importActual<any>("../../../../tests/_helpers/tenantDb")).call(router, "PATCH", path, body);
const SCRIPT = "Ask for the owner and offer our service.";
const now = { aiCallerName: "Alex", aiCallerCompany: "Acme", aiCallerPhone: "+14155550100", aiSystemPrompt: SCRIPT };
const rows = () => db.rows("auditLog");

beforeEach(() => {
  h.operator = false;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  db.reset();
  db.seed("organization", { id: "a", onboardingStep: "x", ...now }, { id: "b", ...now });
});

it.each(["/ai-caller", "/"])("PATCH %s: names before and after, and only that the script and number changed", async (path) => {
  expect((await patch(path, { aiCallerName: "Maya", aiCallerCompany: "Acme", aiCallerPhone: "+14155550199", aiSystemPrompt: `${SCRIPT} Be brief.` })).status).toBe(200);
  expect(rows()).toEqual([expect.objectContaining({
    action: "AI_CALLER_UPDATE", actorId: "u", organizationId: "a", entityId: "a",
    metadata: { diff: { fields: ["aiCallerName", "aiCallerPhone", "aiSystemPrompt"], aiCallerName: { from: "Alex", to: "Maya" } } },
  })]);
  expect(JSON.stringify(rows())).not.toMatch(/owner|0199/);
  expect(db.rows("organization").map((o) => o.aiCallerName)).toEqual(["Maya", "Alex"]);
});

it("saved without a change, or only the sign-up step: no row", async () => {
  expect((await patch("/ai-caller", now)).status).toBe(200);
  expect((await patch("/", { onboardingStep: "done" })).status).toBe(200);
  expect(rows()).toEqual([]);
  expect(db.rows("organization")[0].onboardingStep).toBe("done");
});

it("an operator's change is marked as ours", async () => {
  h.operator = true;
  await patch("/ai-caller", { ...now, aiCallerName: "Maya" });
  expect(rows()[0].metadata.byOperator).toBe(true);
});

it("the row can't be written: nothing is saved", async () => {
  db.failOnce("auditLog", "create");
  expect((await patch("/ai-caller", { ...now, aiCallerName: "Maya" })).status).toBe(500);
  expect(db.rows("organization")[0].aiCallerName).toBe("Alex");
});
