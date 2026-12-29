/** CAL-268 — the history on a contact's page. Real route on a fake database. */
import { beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import contactsRouter from "../routes/contacts.js";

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
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));
const history = async (id = "c") => {
  const { call: send } = await vi.importActual<any>("../../../../tests/_helpers/tenantDb");
  const { status, body } = await send(contactsRouter, "GET", `/${id}/timeline`);
  return { status, ...(body as { events: Row[]; hasMore: boolean }) };
};
const PHONE = "+14155550100";

beforeEach(() => {
  db.reset();
  db.seed("contact", { id: "c", organizationId: "a", phone: PHONE }, { id: "other", organizationId: "b", phone: PHONE });
  for (const [org, o] of [["a", "own"], ["b", "foreign"]]) {
    db.seed("lead", { id: `${o}-linked`, organizationId: org, contactId: "c", phone: "+14155550199" });
    db.seed("lead", { id: `${o}-phone`, organizationId: org, contactId: null, phone: PHONE });
    db.seed("lead", { id: `${o}-stranger`, organizationId: org, contactId: null, phone: "+14155550198" });
  }
});
const seedCall = (id: string, leadId: string, minute: number, more: Row = {}) =>
  db.seed("callLog", { id, leadId, status: "COMPLETED", duration: 60, summary: id, cost: 9, transcript: "secret", createdAt: at(minute), deletedAt: null, ...more });

it("calls, notes, finished tasks, deals and sent emails, newest first", async () => {
  const own = { organizationId: "a", contactId: "c", leadId: null, deletedAt: null };
  seedCall("call", "own-linked", 1);
  seedCall("call-by-phone", "own-phone", 3);
  db.seed("note", { ...own, id: "note", content: "Hello", createdAt: at(2) });
  db.seed("task", { ...own, id: "task", title: "Send offer", completed: true, completedAt: at(6), createdAt: at(0) });
  db.seed("task", { ...own, id: "open", title: "Later", completed: false, completedAt: null, createdAt: at(0) });
  db.seed("deal", { ...own, id: "deal", title: "Offer", createdAt: at(4) });
  db.seed("emailCampaign", { id: "ec", organizationId: "a", subject: "News" });
  db.seed("emailSend", { id: "email", organizationId: "a", contactId: "c", campaignId: "ec", status: "OPENED", sentAt: at(5) });
  db.seed("emailSend", { id: "waiting", organizationId: "a", contactId: "c", campaignId: "ec", status: "QUEUED", sentAt: null });

  const { status, events, hasMore } = await history();
  expect([status, hasMore]).toEqual([200, false]);
  expect(events.map((e) => [e.type, e.sourceId])).toEqual([
    ["TASK_COMPLETED", "task"], ["EMAIL_SENT", "email"], ["DEAL_CREATED", "deal"], ["CALL", "call-by-phone"], ["NOTE", "note"], ["CALL", "call"],
  ]);
  expect(events.map((e) => e.payload)).toEqual([
    { title: "Send offer" }, { subject: "News", status: "OPENED" }, { title: "Offer" },
    { status: "COMPLETED", duration: 60, summary: "call-by-phone" }, { content: "Hello" }, { status: "COMPLETED", duration: 60, summary: "call" },
  ]);
});

it("nothing of another customer's, of other people or deleted", async () => {
  const theirs = { organizationId: "b", contactId: "c", deletedAt: null, createdAt: at(1) };
  seedCall("1", "foreign-linked", 1);
  seedCall("2", "foreign-phone", 1);
  seedCall("3", "own-stranger", 1);
  seedCall("4", "own-linked", 1, { deletedAt: at(2) });
  db.seed("note", { ...theirs, id: "5", leadId: null, content: "x" });
  db.seed("task", { ...theirs, id: "6", leadId: null, title: "x", completed: true, completedAt: at(1) });
  db.seed("note", { id: "9", organizationId: "a", contactId: null, leadId: "own-stranger", deletedAt: null, content: "x", createdAt: at(1) });
  db.seed("deal", { ...theirs, id: "7", title: "x" });
  const deleted = { organizationId: "a", contactId: "c", leadId: null, createdAt: at(1), deletedAt: at(2) };
  db.seed("note", { ...deleted, id: "10", content: "x" });
  db.seed("task", { ...deleted, id: "11", title: "x", completed: true, completedAt: at(1) });
  db.seed("deal", { ...deleted, id: "12", title: "x" });
  db.seed("emailCampaign", { id: "ec", organizationId: "b", subject: "x" });
  db.seed("emailSend", { id: "8", organizationId: "b", contactId: "c", campaignId: "ec", status: "SENT", sentAt: at(1) });
  expect(await history()).toEqual({ status: 200, events: [], hasMore: false });
  expect((await history("other")).status).toBe(404);
});

it("a note and a task on a lead with the contact's number", async () => {
  const own = { organizationId: "a", contactId: null, leadId: "own-phone", deletedAt: null };
  db.seed("note", { ...own, id: "note", content: "x", createdAt: at(1) });
  db.seed("task", { ...own, id: "task", title: "x", completed: true, completedAt: at(2) });
  expect((await history()).events.map((e) => e.sourceId)).toEqual(["task", "note"]);
});

it.each(["+14155550100", "4155550100", "14155550100"])("a lead stored as %s is found, whatever the contact's form", async (phone) => {
  db.seed("contact", { id: "typed", organizationId: "a", phone: phone === PHONE ? "4155550100" : PHONE });
  db.seed("lead", { id: "stored", organizationId: "a", contactId: null, phone });
  seedCall("1", "stored", 1);
  expect((await history("typed")).events.map((e) => e.sourceId)).toEqual(["1"]);
});

it("a contact without a phone number doesn't get the calls of leads without one", async () => {
  db.seed("contact", { id: "blank", organizationId: "a", phone: "" });
  db.seed("lead", { id: "blank-lead", organizationId: "a", contactId: null, phone: "" });
  seedCall("1", "blank-lead", 1);
  expect((await history("blank")).events).toEqual([]);
});

it("our own note on a running outreach call isn't shown", async () => {
  seedCall("1", "own-linked", 1, { status: "INITIATED", summary: "__outreach_recipient__:r1\nprompt: internal" });
  expect((await history()).events[0].payload).toEqual({ status: "INITIATED", duration: 60, summary: null });
});

it("the latest 50, and says that there are more", async () => {
  for (let i = 0; i < 51; i++) seedCall(`call-${i}`, "own-linked", i);
  const { events, hasMore } = await history();
  expect([events.length, events[0].sourceId, events[49].sourceId, hasMore]).toEqual([50, "call-50", "call-1", true]);
});
