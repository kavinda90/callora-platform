/**
 * CAL-039 — planColdSendEvent is pure: (ColdSend row, event type, now) -> plan | null.
 */
import { describe, it, expect, vi } from "vitest";

const txMock = vi.hoisted(() => ({ coldSend: { updateMany: vi.fn() } }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: { $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(txMock) },
}));

import { planColdSendEvent, applyColdSendPlan, type ColdSendPlan, type ColdSendRow } from "../lib/coldSendEvents.js";

const NOW = new Date("2026-11-28T12:00:00Z");
const row = (o: Partial<ColdSendRow> = {}): ColdSendRow => ({
  id: "cs-1",
  organizationId: "a",
  sequenceId: "seq-1",
  recipientId: "rcpt-1",
  senderId: "snd-1",
  status: "SENT",
  deliveredAt: null,
  openedAt: null,
  clickedAt: null,
  bouncedAt: null,
  complainedAt: null,
  ...o,
});
const SEEN = new Date("2026-11-01T00:00:00Z");

describe("planColdSendEvent", () => {
  it.each([
    ["email.delivered", { deliveredAt: null }, { deliveredAt: NOW }, "totalDelivered", null, null],
    ["email.opened", { openedAt: null }, { openedAt: NOW, openCount: { increment: 1 } }, "totalOpened", null, null],
    ["email.clicked", { clickedAt: null }, { clickedAt: NOW, clickCount: { increment: 1 } }, "totalClicked", null, null],
    ["email.bounced", { bouncedAt: null }, { bouncedAt: NOW }, "totalBounced", "BOUNCED", 2],
    ["email.complained", { complainedAt: null }, { complainedAt: NOW }, "totalComplained", "UNSUBSCRIBED", 10],
    ["email.unsubscribed", { status: { notIn: ["QUEUED", "UNKNOWN", "BOUNCED", "COMPLAINED"] } }, { status: "BOUNCED" }, "totalUnsubscribed", "UNSUBSCRIBED", null],
    ["contact.unsubscribed", { status: { notIn: ["QUEUED", "UNKNOWN", "BOUNCED", "COMPLAINED"] } }, { status: "BOUNCED" }, "totalUnsubscribed", "UNSUBSCRIBED", null],
  ])("%s -> guard, data, counter, stop, penalty", (type, guard, data, counter, stopRecipient, penalty) => {
    const status = type.endsWith("unsubscribed") ? "BOUNCED" : type.slice("email.".length).toUpperCase();
    expect(planColdSendEvent(row(), type, NOW)).toEqual({ guard, data, status, counter, stopRecipient, penalty });
  });

  it.each([
    ["email.delivered", { deliveredAt: SEEN }],
    ["email.opened", { openedAt: SEEN }],
    ["email.clicked", { clickedAt: SEEN }],
    ["email.bounced", { bouncedAt: SEEN }],
    ["email.complained", { complainedAt: SEEN }],
    ["email.unsubscribed", { status: "BOUNCED" }],
    ["contact.unsubscribed", { status: "BOUNCED" }],
    ["email.unsubscribed", { status: "COMPLAINED" }],
  ])("%s on a row that already shows the outcome -> null", (type, over) => {
    expect(planColdSendEvent(row(over), type, NOW)).toBeNull();
  });

  it.each(["email.sent", "email.delivery_delayed", "email.failed", "unknown", ""])("%s -> null", (type) => {
    expect(planColdSendEvent(row(), type, NOW)).toBeNull();
  });

  it("never carries a penalty without a recipient stop", () => {
    for (const t of ["email.delivered", "email.opened", "email.clicked", "email.bounced", "email.complained", "email.unsubscribed"]) {
      const plan = planColdSendEvent(row(), t, NOW)!;
      if (plan.penalty !== null) expect(plan.stopRecipient).not.toBeNull();
    }
  });
});

describe("applyColdSendPlan", () => {
  const row = {
    id: "cs-1", sequenceId: "seq-1", recipientId: "r-1", senderId: null, status: "SENT",
    deliveredAt: null, openedAt: null, clickedAt: null, bouncedAt: null, complainedAt: null,
  } as ColdSendRow;
  const plan = (guard: Record<string, unknown>): ColdSendPlan => ({
    guard, data: { status: "BOUNCED" }, status: "BOUNCED", counter: "totalBounced", stopRecipient: null, penalty: null,
  });

  it("a guard containing id cannot change the target", async () => {
    txMock.coldSend.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(applyColdSendPlan(row, plan({ id: "other" }), new Date())).resolves.toBe(false);
    expect(txMock.coldSend.updateMany.mock.calls[0][0].where.id).toBe("cs-1");
  });

  it("throws when the guarded update matches more than one row", async () => {
    txMock.coldSend.updateMany.mockResolvedValueOnce({ count: 2 });
    await expect(applyColdSendPlan(row, plan({ bouncedAt: null }), new Date())).rejects.toThrow(/2 rows/);
  });
});
