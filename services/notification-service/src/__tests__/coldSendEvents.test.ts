/**
 * CAL-039 — planColdSendEvent is pure: (ColdSend row, event type, now) -> plan | null.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("@callora/shared", () => ({ prisma: {} }));

import { planColdSendEvent, type ColdSendRow } from "../lib/coldSendEvents.js";

const NOW = new Date("2026-11-28T12:00:00Z");
const row = (o: Partial<ColdSendRow> = {}): ColdSendRow => ({
  id: "cs-1",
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
    ["email.delivered", { deliveredAt: null }, { deliveredAt: NOW, status: "DELIVERED" }, "totalDelivered", null, null],
    ["email.opened", { openedAt: null }, { openedAt: NOW, status: "OPENED", openCount: { increment: 1 } }, "totalOpened", null, null],
    ["email.clicked", { clickedAt: null }, { clickedAt: NOW, status: "CLICKED", clickCount: { increment: 1 } }, "totalClicked", null, null],
    ["email.bounced", { bouncedAt: null }, { bouncedAt: NOW, status: "BOUNCED" }, "totalBounced", "BOUNCED", 2],
    ["email.complained", { complainedAt: null }, { complainedAt: NOW, status: "COMPLAINED" }, "totalComplained", "UNSUBSCRIBED", 10],
    ["email.unsubscribed", { status: { not: "BOUNCED" } }, { status: "BOUNCED" }, "totalUnsubscribed", "UNSUBSCRIBED", null],
    ["contact.unsubscribed", { status: { not: "BOUNCED" } }, { status: "BOUNCED" }, "totalUnsubscribed", "UNSUBSCRIBED", null],
  ])("%s -> guard, data, counter, stop, penalty", (type, guard, data, counter, stopRecipient, penalty) => {
    expect(planColdSendEvent(row(), type, NOW)).toEqual({ guard, data, counter, stopRecipient, penalty });
  });

  it.each([
    ["email.delivered", { deliveredAt: SEEN }],
    ["email.opened", { openedAt: SEEN }],
    ["email.clicked", { clickedAt: SEEN }],
    ["email.bounced", { bouncedAt: SEEN }],
    ["email.complained", { complainedAt: SEEN }],
    ["email.unsubscribed", { status: "BOUNCED" }],
    ["contact.unsubscribed", { status: "BOUNCED" }],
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
