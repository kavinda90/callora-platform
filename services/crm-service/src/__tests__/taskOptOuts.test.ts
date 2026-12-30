/** CAL-302 — an open task says when its lead must not be called. Real route on a fake database. */
import { beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import tasksRouter from "../routes/tasks.js";

vi.mock("@callora/shared", async () => {
  const fake = (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb();
  // As the real client: deleted rows are left out unless they are asked for.
  const findMany = ({ _includeDeleted, where, ...args }: any) =>
    fake.lead.findMany({ ...args, where: _includeDeleted ? where : { ...where, deletedAt: null } });
  const lead = new Proxy(fake.lead, { get: (model, op) => (op === "findMany" ? findMany : model[op]) });
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: new Proxy(fake, { get: (db, key) => (key === "lead" ? lead : db[key]) }),
  };
});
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
  expect(all[0]).not.toHaveProperty("contact");
});

it.each<[string, () => void]>([
  ["the lead is marked", () => { db.reset(); lead("l", { doNotCall: true }); task("t", "l"); }],
  ["another lead with the number is marked, however it is written", () => lead("l2", { phone: "4155550100", doNotCall: true })],
  ["another lead, written as Google does", () => lead("l2", { phone: "(415) 555-0100", doNotCall: true })],
  ["the task's own lead is written as Google does", () => { db.reset(); lead("l", { phone: "(415) 555-0100" }); lead("l2", { doNotCall: true }); task("t", "l"); }],
  ["the blacklist, written with dashes", () => db.seed("blacklist", { id: "b", organizationId: "a", phoneNumber: "415-555-0100" })],
  ["a task with only a contact", () => { db.reset(); db.seed("contact", { id: "c", organizationId: "a", phone: PHONE }); lead("l2", { doNotCall: true }); task("t", null, { contactId: "c" }); }],
  ["another lead of the same contact, with another number", () => { db.reset(); db.seed("contact", { id: "c", organizationId: "a", phone: PHONE }); lead("l2", { phone: "+14155550199", doNotCall: true, contactId: "c" }); task("t", null, { contactId: "c" }); }],
  ["the same from the task's lead, without a number", () => { db.reset(); lead("l", { phone: null, contactId: "c" }); lead("l2", { phone: null, doNotCall: true, contactId: "c" }); task("t", "l"); }],
  ["a task whose lead belongs to another contact than the task's", () => { db.reset(); db.seed("contact", { id: "c", organizationId: "a", phone: null }); lead("l", { phone: null, contactId: "c2" }); lead("l2", { phone: null, doNotCall: true, contactId: "c2" }); task("t", "l", { contactId: "c" }); }],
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
  ["a marked lead of another contact, or of none", () => { db.reset(); lead("l", { contactId: null }); lead("l2", { phone: "+14155550199", doNotCall: true, contactId: null }); lead("l3", { phone: "+14155550198", doNotCall: true, contactId: "c2" }); task("t", "l"); }],
  ["a finished task", () => { db.reset(); lead("l", { doNotCall: true }); task("t", "l", { completed: true }); }],
  ["an old wrong link to another customer's contact", () => { db.reset(); db.seed("contact", { id: "c", organizationId: "b", phone: PHONE }); lead("l2", { doNotCall: true }); task("t", null, { contactId: "c" }); }],
  ["an old wrong link to another customer's lead", () => { db.reset(); lead("l", { organizationId: "b", doNotCall: true }); task("t", "l"); }],
])("no warning: %s", async (_what, given) => {
  given();
  expect(await warned()).toEqual([]);
});

it("a number that can't be read is said to be so; no number isn't", async () => {
  db.reset();
  lead("l", { phone: "call reception" });
  lead("none", { phone: null });
  task("t", "l");
  task("t2", "none");
  task("done", "l", { completed: true });
  const said = await tasks();
  expect(Object.fromEntries(said.map((t) => [t.id, t.phoneUnclear]))).toEqual({ t: true, t2: false, done: false });
  expect(JSON.stringify(said)).not.toContain("reception");
});

it("very many tasks: each is checked, in several queries", async () => {
  for (let i = 0; i < 1_100; i++) {
    const phone = `+1415${String(5_550_200 + i)}`;
    lead(`m${i}`, { phone });
    task(`t${i}`, `m${i}`);
  }
  db.seed("dncEntry", { id: "d", phoneE164: "+14155551299", source: "x", expiresAt: null });
  expect(await warned()).toEqual(["t1099"]);
});
