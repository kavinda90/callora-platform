/** CAL-121 — what a deletion keeps for a set time goes when the time is over (D-033). */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@callora/shared", async () => {
  const db = (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb();
  return { ...(await vi.importActual<object>("@callora/shared")), prisma: db, rawPrisma: db };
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

describe("eraseExpired", () => {
  it("nothing before its time", async () => {
    const before = db.snapshot();
    expect(await eraseExpired(new Date("2028-01-09T00:00:00Z"))).toBe(1);
    expect(db.snapshot()).toEqual(before);
  });

  it("the email log after 12 months, nothing else", async () => {
    await eraseExpired(after(1));
    expect(ids("emailLog")).toEqual(["mail-asked", "mail-kept"]);
    expect(ids("creditTransaction")).toHaveLength(3);
    expect(phone("yes-gone")).toBe("+1");
  });

  it("proof of consent 5 years after the deletion; opt-outs keep their number", async () => {
    await eraseExpired(after(5));
    expect(phone("yes-gone")).toBe("+1");
    await eraseExpired(after(5, 1));
    const none = { consentGiven: false, consentTimestamp: null, consentSource: null, consentIpAddress: null };
    expect(db.row("lead", "yes-gone")).toMatchObject({ phone: null, ...none });
    expect(db.row("lead", "both-gone")).toMatchObject({ phone: "+2", doNotCall: true, ...none });
    expect(phone("no-gone")).toBe("+3");
    expect(ids("auditLog")).toContain("did-gone");
  });

  it("payments, usage and the audit log after 7 years, the record of the deletion last", async () => {
    await eraseExpired(after(7));
    for (const model of ["creditTransaction", "dunningState", "usageRecord"]) expect(ids(model).filter((i: string) => !others(i))).toEqual([]);
    expect(ids("auditLog").filter((i: string) => !others(i))).toEqual(["deletion"]);
    await eraseExpired(after(7, 42));
    expect(ids("auditLog").filter((i: string) => !others(i))).toEqual([]);
    expect(phone("no-gone")).toBe("+3");
  });

  it("never touches a customer who is still there, or whose deletion was not carried out", async () => {
    const before = db.snapshot();
    await eraseExpired(after(30));
    const now = db.snapshot();
    for (const model of Object.keys(before)) {
      expect(now[model].filter((r: { id: string }) => others(r.id))).toEqual(before[model].filter((r: { id: string }) => others(r.id)));
    }
  });

  it("a deletion that was called off afterwards counts as none", async () => {
    await db.organization.update({ where: { id: "gone" }, data: { gdprDeletedAt: null } });
    expect(await eraseExpired(after(30))).toBe(0);
    expect(ids("emailLog")).toHaveLength(3);
  });
});
