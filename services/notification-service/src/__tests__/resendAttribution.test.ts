/**
 * CAL-038 — which tenant an outbound Resend event belongs to
 * (lib/resendAttribution.ts): the case table, the address order and the reads.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fakeDb } from "./helpers/fakePrisma.js";
import {
  attributeResendEvent,
  findOwningRows,
  MAX_EMAIL_LOG_MATCHES,
  type MatchedColdSend,
  type MatchedEmailLog,
  type MatchedEmailSend,
  type OwningRows,
} from "../lib/resendAttribution.js";

vi.mock("@callora/shared", async () => ({ ...(await vi.importActual<object>("@callora/shared")), prisma: (await import("./helpers/fakePrisma.js")).fakeDb.client }));

beforeEach(() => fakeDb.reset());

const cold = (organizationId: string, email = "cold@x.test") =>
  ({ id: "cs", organizationId, email }) as MatchedColdSend;
const campaign = (organizationId: string, email = "campaign@x.test") =>
  ({ id: "es", organizationId, email }) as MatchedEmailSend;
const log = (organizationId: string | null, recipient = "log@x.test", id = "l1"): MatchedEmailLog => ({
  id,
  organizationId,
  recipient,
});
const rows = (partial: Partial<OwningRows> = {}): OwningRows => ({
  coldSend: null,
  emailSend: null,
  emailLogs: [],
  ...partial,
});
const manyLogs = (n: number) => Array.from({ length: n }, (_, i) => log("org-a", "log@x.test", `l${i}`));

describe("attributeResendEvent: cases", () => {
  it.each<[string, Partial<OwningRows>, string, string | null]>([
    ["no rows", {}, "unmatched", null],
    ["a ColdSend", { coldSend: cold("org-a") }, "org", "org-a"],
    ["an EmailSend", { emailSend: campaign("org-a") }, "org", "org-a"],
    ["an EmailLog", { emailLogs: [log("org-a")] }, "org", "org-a"],
    ["all three in one org", { coldSend: cold("org-a"), emailSend: campaign("org-a"), emailLogs: [log("org-a")] }, "org", "org-a"],
    ["only null-org logs", { emailLogs: [log(null), log(null, "log@x.test", "l2")] }, "platform", null],
    ["two orgs across tables", { coldSend: cold("org-b"), emailLogs: [log("org-a")] }, "conflicting", null],
    ["two orgs in the send tables", { coldSend: cold("org-b"), emailSend: campaign("org-a") }, "conflicting", null],
    ["an org and a null org", { emailLogs: [log("org-a"), log(null, "log@x.test", "l2")] }, "conflicting", null],
  ])("%s", (_label, partial, kind, organizationId) => {
    expect(attributeResendEvent(rows(partial), "to@x.test")).toMatchObject({ kind, organizationId });
  });

  it("treats a missing organizationId as null, never undefined", () => {
    const bare = { id: "l1", recipient: "log@x.test" } as MatchedEmailLog;

    const platform = attributeResendEvent(rows({ emailLogs: [bare] }), undefined);
    expect(platform).toMatchObject({ kind: "platform", organizationId: null });
    expect(attributeResendEvent(rows({ emailLogs: [bare, log("org-a")] }), undefined).kind).toBe("conflicting");
  });

  it(`accepts ${MAX_EMAIL_LOG_MATCHES} logs in one org and rejects one more`, () => {
    expect(MAX_EMAIL_LOG_MATCHES).toBe(20);
    expect(attributeResendEvent(rows({ emailLogs: manyLogs(20) }), undefined)).toMatchObject({
      kind: "org",
      organizationId: "org-a",
    });
    expect(attributeResendEvent(rows({ emailLogs: manyLogs(21) }), undefined)).toMatchObject({
      kind: "conflicting",
      organizationId: null,
    });
  });
});

describe("attributeResendEvent: address", () => {
  const all = { coldSend: cold("o", "Cold@X.test"), emailSend: campaign("o", "Campaign@X.test"), emailLogs: [log("o", "Log@X.test")] };

  it.each<[string, Partial<OwningRows>, string]>([
    ["ColdSend first", all, "cold@x.test"],
    ["then EmailSend", { emailSend: all.emailSend, emailLogs: all.emailLogs }, "campaign@x.test"],
    ["then the first EmailLog", { emailLogs: [...all.emailLogs, log("o", "second@x.test", "l2")] }, "log@x.test"],
    ["then data.to when the row has none", { emailLogs: [log("o", "")] }, "to@x.test"],
    ["then data.to for a platform row with none", { emailLogs: [log(null, "")] }, "to@x.test"],
    ["data.to when unmatched", {}, "to@x.test"],
    ["data.to when conflicting", { coldSend: cold("o"), emailLogs: [log("other")] }, "to@x.test"],
  ])("%s, lower-cased", (_label, partial, address) => {
    expect(attributeResendEvent(rows(partial), "To@X.test").address).toBe(address);
  });

  it('is "" when there is no address at all', () => {
    expect(attributeResendEvent(rows(), undefined).address).toBe("");
  });
});

describe("findOwningRows", () => {
  const seed = () => {
    fakeDb.seed("coldSend", { id: "cs", providerMessageId: "m1" });
    fakeDb.seed("emailSend", { id: "es", providerMessageId: "m1" });
    fakeDb.seed(
      "emailLog",
      { id: "newer", providerMessageId: "m1", createdAt: 200 },
      { id: "older", providerMessageId: "m1", createdAt: 100 },
      { id: "other", providerMessageId: "m2", createdAt: 50 },
    );
  };

  it.each([undefined, ""])("makes no query for message id %j", async (id) => {
    seed();
    expect(await findOwningRows(id, "email.bounced")).toEqual(rows());
    expect(fakeDb.client.coldSend.findUnique).not.toHaveBeenCalled();
    expect(fakeDb.client.emailSend.findUnique).not.toHaveBeenCalled();
    expect(fakeDb.client.emailLog.findMany).not.toHaveBeenCalled();
  });

  it("returns every matching row, logs oldest first, and only reads", async () => {
    seed();
    const found = await findOwningRows("m1", "email.bounced");

    expect(found.coldSend?.id).toBe("cs");
    expect(found.emailSend?.id).toBe("es");
    expect(found.emailLogs.map((l) => l.id)).toEqual(["older", "newer"]);
    expect(fakeDb.writes()).toEqual([]);
  });

  it("bounds the EmailLog read to one more than the limit, filtered by message id only", async () => {
    await findOwningRows("m1", "email.bounced");

    expect(fakeDb.client.emailLog.findMany).toHaveBeenCalledWith({
      where: { providerMessageId: "m1" },
      select: { id: true, organizationId: true, recipient: true },
      orderBy: { createdAt: "asc" },
      take: 21,
    });
  });

  it.each([
    "email.bounced",
    "email.delivery_delayed",
    "email.complained",
    "email.delivered",
    "email.opened",
    "email.clicked",
  ])("reads EmailLog for %s", async (type) => {
    seed();
    expect((await findOwningRows("m1", type)).emailLogs).toHaveLength(2);
  });

  it.each(["email.sent", "email.unsubscribed", "contact.unsubscribed", "unknown"])(
    "skips the EmailLog scan for %s but still reads the send tables",
    async (type) => {
      seed();
      const found = await findOwningRows("m1", type);

      expect(fakeDb.client.emailLog.findMany).not.toHaveBeenCalled();
      expect(found.coldSend?.id).toBe("cs");
      expect(found.emailSend?.id).toBe("es");
    },
  );
});
