/** CAL-280: until an outreach call has a result, its summary is our own note. The call score page leaves it out. */
import { beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import router from "../routes/analytics.js";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../middleware/requireAuth.js", async (original) => ({
  ...(await original<object>()),
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: "a", role: "ADMIN" };
    next();
  },
}));

type Row = Record<string, any>;
const db = prisma as unknown as { reset(): void; seed(model: string, ...rows: Row[]): void };
const get = async (path: string): Promise<{ status: number; body: any }> =>
  (await vi.importActual<any>("../../../../tests/_helpers/tenantDb")).call(router, "GET", path);

const NOTE = "__outreach_recipient__:r1\nprompt: the script";
beforeEach(() => {
  db.reset();
  db.seed("lead", { id: "l1", organizationId: "a", campaignId: null, contactId: "p1", businessName: "Shop", status: "CALLED", deletedAt: null });
  db.seed("callLog", { id: "c1", leadId: "l1", status: "INITIATED", duration: 0, transcript: null, summary: NOTE, deletedAt: null });
  db.seed("callLog", { id: "c2", leadId: "l1", status: "COMPLETED", duration: 60, transcript: "Hello", summary: "They want a demo.", deletedAt: null });
  for (const id of ["c1", "c2"]) db.seed("callScorecard", { id: `score-${id}`, organizationId: "a", callLogId: id });
});

it("a call's score shows a real summary, and not the note", async () => {
  expect((await get("/scorecards/score-c1")).body.call).toMatchObject({ status: "INITIATED", summary: null });
  expect((await get("/scorecards/score-c2")).body.call.summary).toBe("They want a demo.");
});
