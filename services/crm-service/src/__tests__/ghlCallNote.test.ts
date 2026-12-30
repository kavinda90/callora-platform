/** CAL-280: until an outreach call has a result, its summary is our own note. It never goes to GoHighLevel. */
import { beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import { pushCallLogNote } from "../services/ghlSync.js";

const h = vi.hoisted(() => ({ note: vi.fn(async (_args: { body: string }) => undefined) }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../services/ghlClient.js", async (original) => ({
  ...(await original<object>()),
  postContactNote: h.note,
  updateContactCustomField: async () => undefined,
}));

type Row = Record<string, any>;
const db = prisma as unknown as { reset(): void; seed(model: string, ...rows: Row[]): void };

const NOTE = "__outreach_recipient__:r1\nprompt: the script";
beforeEach(() => {
  db.reset();
  db.seed("lead", { id: "l1", organizationId: "a", campaignId: null, contactId: "p1", businessName: "Shop", status: "CALLED", deletedAt: null });
  db.seed("callLog", { id: "c1", leadId: "l1", status: "INITIATED", duration: 0, transcript: null, summary: NOTE, deletedAt: null });
  db.seed("callLog", { id: "c2", leadId: "l1", status: "COMPLETED", duration: 60, transcript: "Hello", summary: "They want a demo.", deletedAt: null });
  h.note.mockClear();
  db.seed("contact", { id: "p1", organizationId: "a", ghlContactId: "ghl-1", deletedAt: null });
  db.seed("ghlConnection", { id: "g", organizationId: "a", status: "ACTIVE", syncCallLogsOut: true, statusFieldId: "f" });
});

it("the note in GoHighLevel has a real summary, and not ours", async () => {
  await pushCallLogNote({ organizationId: "a", callLogId: "c1" });
  await pushCallLogNote({ organizationId: "a", callLogId: "c2" });
  const [unanswered, answered] = h.note.mock.calls.map(([args]) => args.body);
  expect(unanswered).toContain("INITIATED");
  expect(unanswered).not.toMatch(/outreach_recipient|the script/);
  expect(answered).toContain("They want a demo.");
});
