/** CAL-121 — what a deletion keeps for a set time goes when the time is over (D-033). */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@callora/shared", async () => {
  const db = (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb();
  return { ...(await vi.importActual<object>("@callora/shared")), prisma: {}, rawPrisma: db, reportError: () => undefined };
});

import { rawPrisma } from "@callora/shared";
import { eraseExpired } from "../services/retention.js";

const db = rawPrisma as any;
const DELETED = new Date("2027-03-10T00:00:00Z");
const OLD = new Date("2027-01-10T00:00:00Z");
const after = (years: number, days = 0) => new Date(Date.UTC(2027 + years, 2, 10 + days));
const ids = (model: string) => db.rows(model).map((r: { id: string }) => r.id).sort();

beforeEach(() => {
  db.reset();
  // "asked": its deletion was asked for but never carried out.
  for (const org of ["gone", "kept", "asked"]) {
    db.seed("organization", { id: org, gdprDeletedAt: org === "kept" ? null : DELETED });
    db.seed("emailLog", { id: `mail-${org}`, organizationId: org, createdAt: OLD });
    db.seed("creditTransaction", { id: `paid-${org}`, organizationId: org, createdAt: OLD });
    db.seed("dunningState", { id: `owed-${org}`, organizationId: org, createdAt: OLD });
    db.seed("usageRecord", { id: `used-${org}`, organizationId: org, periodEnd: OLD });
    db.seed("auditLog", { id: `did-${org}`, organizationId: org, targetOrganizationId: org, action: "LOGIN", createdAt: OLD });
    db.seed("auditLog", { id: `operator-${org}`, organizationId: null, targetOrganizationId: org, action: "ORG_NOTE", createdAt: OLD });
    const consent = { organizationId: org, consentGiven: true, consentTimestamp: OLD, consentSource: "form", consentIpAddress: "ip", deletedAt: null };
    db.seed("lead", { id: `yes-${org}`, phone: "+1", doNotCall: false, ...consent });
    db.seed("lead", { id: `both-${org}`, phone: "+2", doNotCall: true, ...consent });
    db.seed("lead", { id: `no-${org}`, organizationId: org, phone: "+3", doNotCall: true, consentGiven: false });
  }
  db.seed("auditLog", { id: "deletion", organizationId: "gone", targetOrganizationId: "gone", action: "GDPR_DELETE", createdAt: DELETED });
});

const others = (id: string) => !id.endsWith("-gone") && id !== "deletion";
const phone = (id: string) => db.row("lead", id).phone;

const goneRows = () =>
  ["emailLog", "creditTransaction", "dunningState", "usageRecord", "auditLog"]
    .flatMap((m) => ids(m)).filter((i: string) => !others(i)).sort();
/** `years` after the rows' own date, plus days. */
const rowAge = (years: number, days: number) => new Date(Date.UTC(2027 + years, 0, 10 + days));

describe("eraseExpired", () => {
  const ALL = ["deletion", "did-gone", "mail-gone", "operator-gone", "owed-gone", "paid-gone", "used-gone"];
  const NO_MAIL = ALL.filter((i) => i !== "mail-gone");

  it.each([
    ["a day before 12 months", rowAge(1, -1), ALL],
    ["a day after 12 months", rowAge(1, 1), NO_MAIL],
    ["a day before 7 years", rowAge(7, -1), NO_MAIL],
    ["a day after 7 years", rowAge(7, 1), ["deletion"]],
    ["7 years after the deletion itself", after(7, 1), []],
  ])("%s", async (_when, now, left) => {
    await eraseExpired(now);
    expect(goneRows()).toEqual(left);
  });

  it("proof of consent 5 years after the deletion; opt-outs keep their number", async () => {
    await eraseExpired(after(5));
    expect(phone("yes-gone")).toBe("+1");
    await eraseExpired(after(5, 1));
    const none = { consentGiven: false, consentTimestamp: null, consentSource: null, consentIpAddress: null };
    expect(db.row("lead", "yes-gone")).toMatchObject({ phone: null, ...none });
    expect(db.row("lead", "both-gone")).toMatchObject({ phone: "+2", doNotCall: true, ...none });
    expect(phone("no-gone")).toBe("+3");
  });

  it("the record of the deletion waits for rows written long after it", async () => {
    db.seed("auditLog", { id: "late-gone", organizationId: "gone", targetOrganizationId: null, action: "LATE_TOPUP", createdAt: after(0, 90) });
    await eraseExpired(after(7, 60));
    expect(goneRows()).toEqual(["deletion", "late-gone"]);
    await eraseExpired(after(7, 91));
    expect(goneRows()).toEqual([]);
  });

  it("never touches a customer who is still there, or whose deletion was not carried out", async () => {
    const before = db.snapshot();
    await eraseExpired(after(30));
    const now = db.snapshot();
    for (const model of Object.keys(before)) {
      expect(now[model].filter((r: { id: string }) => others(r.id))).toEqual(before[model].filter((r: { id: string }) => others(r.id)));
    }
  });

  it.each([
    ["called off", null],
    ["called off, then asked for again and not carried out", after(3)],
  ])("a finished deletion that was %s counts as none", async (_what, gdprDeletedAt) => {
    await db.organization.update({ where: { id: "gone" }, data: { gdprDeletedAt } });
    const before = db.snapshot();
    await eraseExpired(after(30));
    expect(db.snapshot()).toEqual(before);
  });

  it("one that fails: the others go on, and the job fails, to be tried again", async () => {
    db.seed("organization", { id: "gone2", gdprDeletedAt: DELETED });
    db.seed("emailLog", { id: "mail2", organizationId: "gone2", createdAt: OLD });
    db.seed("auditLog", { id: "deletion2", organizationId: "gone2", action: "GDPR_DELETE", createdAt: DELETED });
    db.failOnce("emailLog", "deleteMany");
    await expect(eraseExpired(after(1))).rejects.toThrow("1 of 2");
    expect(ids("emailLog")).toEqual(["mail-asked", "mail-gone", "mail-kept"]);
    expect(await eraseExpired(after(1))).toBe(2);
    expect(ids("emailLog")).toEqual(["mail-asked", "mail-kept"]);
  });
});
