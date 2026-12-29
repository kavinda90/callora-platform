/** CAL-276: every service's audit helper marks an operator, and the customer never learns which one. */
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { customerAudit } from "../shared/src/customerAudit";

const user = { userId: "u", organizationId: "a" };

it("marks an operator, and keeps who it was out of what the customer sees", () => {
  const row = customerAudit({ ...user, impersonatedBy: "op-1" } as typeof user, { diff: { name: "x" }, byOperator: false });
  expect(row).toMatchObject({ actorId: "u", organizationId: "a", targetOrganizationId: "a", metadata: { diff: { name: "x" }, byOperator: true }, target: "operator:op-1" });
  expect(JSON.stringify({ ...row, target: undefined })).not.toContain("op-1");
});

it("says nothing about the customer's own user", () => {
  expect(customerAudit(user)).toEqual({ actorType: "TENANT_USER", actorId: "u", organizationId: "a", targetOrganizationId: "a" });
  expect(customerAudit(user, { a: 1 }).metadata).toEqual({ a: 1 });
});

it("the customer's route doesn't return `target`", () => {
  const source = readFileSync("services/auth-service/src/routes/auditLog.ts", "utf8");
  expect(source).toContain("metadata: true");
  expect(source).not.toMatch(/\btarget:/);
});

it("rows in a customer's name go through the helper", () => {
  const files = execFileSync("git", ["ls-files", "services/*/src/**/*.ts"], { encoding: "utf8" }).trim().split("\n");
  const own = files.filter((f) => !f.includes("__tests__") && /actorType: "TENANT_USER"/.test(readFileSync(f, "utf8")));
  // Each of these refuses operators, or runs without a signed-in user. `domainStatus` uses the helper if it has one.
  expect(own).toEqual([
    "services/auth-service/src/lib/invitations.ts",
    "services/auth-service/src/routes/developerKeys.ts",
    "services/crm-service/src/services/orgDeletion.ts",
    "services/notification-service/src/lib/domainStatus.ts",
  ]);
});
