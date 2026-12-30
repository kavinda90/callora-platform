/** CAL-276: every service's audit helper marks an operator, and the customer never learns which one. */
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { customerAudit } from "../shared/src/customerAudit";

const h = vi.hoisted(() => ({ create: vi.fn(async (_row: { data: Record<string, unknown> }) => undefined) }));
vi.mock("@callora/shared", async (original) => ({ ...(await original<object>()), prisma: { auditLog: { create: h.create } } }));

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

const auditLogs = ["auth", "crm", "calling", "notification", "campaign"].map((name) => `services/${name}-service/src/lib/audit.ts`);
it.each(auditLogs)("%s passes the mark on", async (path) => {
  const { writeAuditLog } = await import(`../${path}`);
  h.create.mockClear();
  await writeAuditLog({ user: { ...user, impersonatedBy: "op-1" } }, "X", "Y", "id", { a: 1 });
  await writeAuditLog({ user }, "X");
  expect(h.create.mock.calls.map(([{ data }]) => [data.target, data.metadata])).toEqual([
    ["operator:op-1", { diff: { a: 1 }, byOperator: true }],
    [undefined, undefined],
  ]);
});

it("rows in a customer's name go through the helper", () => {
  const files = execFileSync("git", ["ls-files", "services", "bundles"], { encoding: "utf8" }).trim().split("\n");
  const own = files.filter((f) => /\/src\/.*\.ts$/.test(f) && !f.includes("__tests__") && /actorType: *["'`]TENANT/.test(readFileSync(f, "utf8")));
  expect(own).toEqual([
    // These refuse operators, or run without a signed-in user.
    "services/auth-service/src/lib/invitations.ts",
    "services/auth-service/src/routes/developerKeys.ts",
    // Customers don't see these rows.
    "services/billing-service/src/lib/credits.ts",
    "services/billing-service/src/routes/billing.ts",
    "services/crm-service/src/services/orgDeletion.ts",
    // Uses the helper if it knows the user.
    "services/notification-service/src/lib/domainStatus.ts",
  ]);
});
