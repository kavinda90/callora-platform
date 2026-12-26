/**
 * CAL-097: a reply through GoHighLevel stops the outreach to that person,
 * however the two sides wrote the number. Real code on a fake database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));

import { handleInboundMessage } from "../services/ghlSync.js";

type Row = Record<string, any>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  row(model: string, id: string): Row | undefined;
  rows(model: string): Row[];
  onRaw(fn: (sql: string, values: any[]) => unknown): void;
};

function seed(contact: Row, recipients: Record<string, Row>) {
  for (const organizationId of ["a", "b"]) {
    db.seed("ghlConnection", { id: `g-${organizationId}`, organizationId, status: "ACTIVE", disconnectedAt: null });
    db.seed("outreachSequence", { id: `s-${organizationId}`, organizationId, stopOnReply: true });
  }
  db.seed("outreachSequence", { id: "s-keeps", organizationId: "a", stopOnReply: false });
  db.seed("contact", { id: "c", organizationId: "a", ghlContactId: "ghl-1", phone: null, email: null, ...contact });
  for (const [id, r] of Object.entries(recipients)) {
    db.seed("outreachRecipient", {
      id, organizationId: "a", sequenceId: "s-a", status: "ACTIVE", phone: null, email: null, ...r,
    });
  }
}
const reply = () => handleInboundMessage({ organizationId: "a", ghlContactId: "ghl-1", channel: "SMS", body: "hi" });
const status = (id: string) => db.row("outreachRecipient", id)?.status;
const digits = (text: string) => text.normalize("NFKC").replace(/[^0-9]+/g, "");
beforeEach(() => {
  db.reset();
  // The query itself runs on Postgres in tests/integration/opt-outs.check.mjs.
  db.onRaw((_sql, [organizationId, wanted, zero, plain]) =>
    db.rows("outreachRecipient").filter(
      (r) =>
        r.organizationId === organizationId &&
        ["ACTIVE", "PENDING"].includes(r.status) &&
        db.row("outreachSequence", r.sequenceId)?.stopOnReply &&
        r.phone &&
        digits(r.phone).split(zero).join(plain).includes(wanted)
    )
  );
});

describe("handleInboundMessage", () => {
  it.each([
    ["+14155550101", "(415) 555-0101"],
    ["415.555.0101 mobile", "+1 415 555 0101"],
    ["+44 (0)20 7946 0958", "+442079460958"],
  ])("contact %s stops recipient %s", async (phone, typed) => {
    seed({ phone }, { same: { phone: typed }, waiting: { phone: typed, status: "PENDING" }, other: { phone: "+14155550199" } });
    expect(await reply()).toEqual({ stopped: 2 });
    expect([status("same"), status("waiting"), status("other")]).toEqual(["REPLIED", "REPLIED", "ACTIVE"]);
  });

  it("matches the email without regard to capitals", async () => {
    seed({ email: "Ann@Example.com" }, { same: { email: "ann@example.com" }, other: { email: "bob@example.com" } });
    await reply();
    expect([status("same"), status("other")]).toEqual(["REPLIED", "ACTIVE"]);
  });

  it("leaves other organisations, finished recipients and sequences that go on after a reply", async () => {
    const phone = "+14155550101";
    seed({ phone }, {
      foreign: { phone, organizationId: "b", sequenceId: "s-b" },
      done: { phone, status: "COMPLETED" },
      keeps: { phone, sequenceId: "s-keeps" },
    });
    expect(await reply()).toEqual({ stopped: 0 });
    expect([status("foreign"), status("done"), status("keeps")]).toEqual(["ACTIVE", "COMPLETED", "ACTIVE"]);
  });

  it("doesn't stop a number that only ends the same", async () => {
    seed({ phone: "+354 555 1234" }, { other: { phone: "415-555-1234" } });
    expect(await reply()).toEqual({ stopped: 0 });
  });

  it("without a readable number, only the same text matches", async () => {
    seed({ phone: "020 7946 0958" }, { same: { phone: "020 7946 0958" }, other: { phone: "020 7946 0959" }, empty: {} });
    expect(await reply()).toEqual({ stopped: 1 });
    expect(status("same")).toBe("REPLIED");
  });

  it("ignores another organisation's contact with the same GoHighLevel id", async () => {
    seed({ phone: "+14155550101", organizationId: "b" }, { r: { phone: "+14155550101" } });
    expect(await reply()).toEqual({ stopped: 0 });
  });
});
