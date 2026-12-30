/** CAL-302 — an open task says when its lead must not be called. Real route on a fake database. */
import { beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import tasksRouter from "../routes/tasks.js";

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

type Row = Record<string, any>;
const db = prisma as unknown as { reset(): void; seed(model: string, ...rows: Row[]): void };
const PHONE = "+14155550100";
const tasks = async (): Promise<Row[]> => {
  const { call } = await vi.importActual<any>("../../../../tests/_helpers/tenantDb");
  const { status, body } = await call(tasksRouter, "GET", "/");
  if (status !== 200) throw new Error(`${status} ${JSON.stringify(body)}`);
  return body;
};
const warned = async () => (await tasks()).filter((t) => t.doNotCall).map((t) => t.id);
const lead = (id: string, more: Row = {}) => db.seed("lead", { id, organizationId: "a", phone: PHONE, doNotCall: false, deletedAt: null, ...more });
const task = (id: string, leadId: string | null, more: Row = {}) =>
  db.seed("task", { id, organizationId: "a", leadId, contactId: null, assignedToId: null, title: "Call back: Biz", completed: false, dueDate: new Date(), ...more });

beforeEach(() => {
  db.reset();
  lead("l");
  task("t", "l");
});

it("nobody opted out: no warning, and the lead isn't in the answer", async () => {
  task("no-lead", null);
  const all = await tasks();
  expect(all.map((t) => t.doNotCall)).toEqual([false, false]);
  expect(JSON.stringify(all)).not.toContain(PHONE);
  expect(all[0]).not.toHaveProperty("lead");
});

it.each<[string, () => void]>([
  ["the lead is marked", () => { db.reset(); lead("l", { doNotCall: true }); task("t", "l"); }],
  ["another lead with the number is marked, however it is written", () => lead("l2", { phone: "4155550100", doNotCall: true })],
  ["also a deleted one", () => lead("l2", { doNotCall: true, deletedAt: new Date() })],
  ["the Blacklist page", () => db.seed("blacklist", { id: "b", organizationId: "a", phoneNumber: PHONE })],
  ["the shared list", () => db.seed("dncEntry", { id: "d", phoneE164: PHONE, source: "x", expiresAt: null })],
])("warns: %s", async (_what, given) => {
  given();
  expect(await warned()).toEqual(["t"]);
});

it.each<[string, () => void]>([
  ["another customer's mark", () => lead("l2", { organizationId: "b", doNotCall: true })],
  ["another customer's blacklist", () => db.seed("blacklist", { id: "b", organizationId: "b", phoneNumber: PHONE })],
  ["an entry that has expired", () => db.seed("dncEntry", { id: "d", phoneE164: PHONE, source: "x", expiresAt: new Date(0) })],
  ["another number", () => lead("l2", { phone: "+14155550199", doNotCall: true })],
  ["a finished task", () => { db.reset(); lead("l", { doNotCall: true }); task("t", "l", { completed: true }); }],
  ["an old wrong link to another customer's lead", () => { db.reset(); lead("l", { organizationId: "b", doNotCall: true }); task("t", "l"); }],
])("no warning: %s", async (_what, given) => {
  given();
  expect(await warned()).toEqual([]);
});
