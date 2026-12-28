/**
 * CAL-071: who may start or retry provisioning, which can buy a phone number.
 * Only an ADMIN of an organisation that is not overdue, suspended, cancelled or
 * marked for deletion. A refused request never reaches calling-service.
 */
import { describe, it, expect, vi } from "vitest";
import * as shared from "@callora/shared";
import { buildApp, call } from "./helpers/http";
import { seedUser, tokenFor } from "./helpers/fixtures";
import { db } from "./helpers/fakeDb";

const app = buildApp();

const STATUSES = ["TRIAL", "ACTIVE", "PAUSED_NO_CREDIT", "PAST_DUE", "SUSPENDED", "CANCELED"] as const;
const ROLES = ["ADMIN", "MEMBER", "VIEWER"] as const;
const STEPS = ["start", "retry"] as const;
const BLOCKED: readonly string[] = ["PAST_DUE", "SUSPENDED", "CANCELED"];

type Step = (typeof STEPS)[number];
type Status = (typeof STATUSES)[number];
type Role = (typeof ROLES)[number];

/** An organisation whose provisioning row is ready for `step`, and one of its users. */
async function tenant(step: Step, status: Status, role: Role, marked: boolean) {
  const { org, user } = await seedUser({ role });
  const row = db.tables.organization.rows.find((o) => o.id === org.id)!;
  Object.assign(row, {
    status,
    aiSystemPrompt: "p".repeat(60),
    gdprDeletedAt: marked ? new Date("2026-12-25T00:00:00.000Z") : null,
  });
  await db.prisma.tenantProvisioning.create({
    data: {
      organizationId: org.id,
      status: step === "retry" ? "FAILED" : "PENDING",
      defaultPaymentMethodId: "pm_1",
      updatedAt: new Date(),
    },
  });
  return { org, user, token: tokenFor(user) };
}

const post = (step: Step, token?: string, body: unknown = {}) =>
  call(app, "POST", `/api/me/provisioning/${step}`, { token, body });

/** Every outgoing request: the shared setup stubs `fetch` afresh for each test. */
const outgoing = () => (fetch as unknown as { mock: { calls: [string, { body: string }][] } }).mock.calls;

function expectOneProvisionRequest(orgId: string) {
  expect(outgoing()).toHaveLength(1);
  const [url, init] = outgoing()[0];
  expect(String(url)).toMatch(/\/internal\/numbers\/provision$/);
  expect(JSON.parse(init.body)).toEqual({ orgId });
}

const cases = STEPS.flatMap((step) =>
  STATUSES.flatMap((status) =>
    ROLES.flatMap((role) => [false, true].map((marked) => ({ step, status, role, marked })))
  )
);

describe.each(cases)("POST /provisioning/$step: $status $role, marked=$marked", ({ step, status, role, marked }) => {
  const blocked = marked || BLOCKED.includes(status);
  const expected = blocked ? 402 : role === "ADMIN" ? 200 : 403;

  it(`answers ${expected}`, async () => {
    const { org, token } = await tenant(step, status, role, marked);
    const res = await post(step, token);

    expect(res.status).toBe(expected);
    if (expected === 200) {
      expectOneProvisionRequest(org.id);
    } else {
      // A marked organisation reads as CANCELED, whatever is stored.
      if (expected === 402) expect(res.body.status).toBe(marked ? "CANCELED" : status);
      expect(outgoing()).toHaveLength(0);
      expect(db.tables.auditLog.rows).toHaveLength(0);
      expect(db.tables.tenantProvisioning.calls.filter((c) => c.op !== "create")).toHaveLength(0);
    }
  });
});

describe.each(STEPS)("POST /provisioning/%s", (step) => {
  it("provisions the caller's organisation, not one named in the request", async () => {
    const other = await tenant(step, "ACTIVE", "ADMIN", false);
    const own = await tenant(step, "ACTIVE", "ADMIN", false);

    const res = await post(step, own.token, { orgId: other.org.id, organizationId: other.org.id });

    expect(res.status).toBe(200);
    expectOneProvisionRequest(own.org.id);
  });

  it("answers 401 without a token or with a revoked one", async () => {
    const { user } = await tenant(step, "ACTIVE", "ADMIN", false);

    expect((await post(step)).status).toBe(401);
    expect((await post(step, tokenFor(user, { tokenVersion: 1 }))).status).toBe(401);
    expect(outgoing()).toHaveLength(0);
  });
});

// The real session check reports a marked organisation as CANCELED. The gate also
// looks at `deletionRequested`, so that admitting CANCELED one day can't let it in.
it.each(STEPS)("POST /provisioning/%s refuses a deletion even if reported ACTIVE", async (step) => {
  const { org, user, token } = await tenant(step, "ACTIVE", "ADMIN", false);
  const check = vi.spyOn(shared, "checkTenantSession").mockResolvedValueOnce({
    ok: true,
    user: { userId: user.id, organizationId: org.id, role: "ADMIN", email: "", tokenVersion: 0 },
    emailVerified: true,
    orgStatus: "ACTIVE",
    deletionRequested: true,
  });

  expect((await post(step, token)).status).toBe(402);
  expect(check).toHaveBeenCalledTimes(1);
  expect(outgoing()).toHaveLength(0);
  check.mockRestore();
});

describe("a retry (CAL-179)", () => {
  const setupOf = (orgId: string) => db.tables.tenantProvisioning.rows.find((r) => r.organizationId === orgId)!;

  it("is under way at once, so that the page waits, and a second click does nothing", async () => {
    const { org, token } = await tenant("retry", "ACTIVE", "ADMIN", false);
    setupOf(org.id).failureReason = "why";
    expect((await post("retry", token)).status).toBe(200);
    expect(setupOf(org.id)).toMatchObject({ status: "PROVISIONING", failureReason: null });
    expect((await post("retry", token)).status).toBe(409);
    expect(outgoing()).toHaveLength(1);
  });

  it("is possible days after a failure, and for one that stood still for an hour, once", async () => {
    const days = await tenant("retry", "ACTIVE", "ADMIN", false);
    setupOf(days.org.id).updatedAt = new Date(Date.now() - 5 * 86_400_000);
    expect((await post("retry", days.token)).status).toBe(200);
    const still = await tenant("retry", "ACTIVE", "ADMIN", false);
    Object.assign(setupOf(still.org.id), { status: "PROVISIONING", updatedAt: new Date(Date.now() - 59 * 60_000) });
    expect((await post("retry", still.token)).status).toBe(409);
    setupOf(still.org.id).updatedAt = new Date(Date.now() - 61 * 60_000);
    expect((await post("retry", still.token)).status).toBe(200);
    expect((await post("retry", still.token)).status).toBe(409);
    expect(outgoing()).toHaveLength(2);
  });

  it("is failed again when it can't be queued, for this customer only", async () => {
    const { org, token } = await tenant("retry", "ACTIVE", "ADMIN", false);
    const other = await tenant("retry", "ACTIVE", "ADMIN", false);
    setupOf(other.org.id).status = "PROVISIONING";
    setupOf(org.id).failureReason = "why";
    vi.mocked(fetch).mockRejectedValueOnce(new Error("down"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await post("retry", token)).status).toBe(502);
    expect(setupOf(org.id)).toMatchObject({ status: "FAILED", failureReason: "why" });
    expect(setupOf(other.org.id).status).toBe("PROVISIONING");
    quiet.mockRestore();
  });
});

describe("the retry limiter comes after the gate", () => {
  it("still allows 5 retries an hour per organisation, and no more", async () => {
    const { org, token } = await tenant("retry", "ACTIVE", "ADMIN", false);
    const other = await tenant("retry", "ACTIVE", "ADMIN", false);

    const setup = db.tables.tenantProvisioning.rows.find((r) => r.organizationId === org.id)!;
    for (let i = 0; i < 5; i++) {
      expect((await post("retry", token)).status).toBe(200);
      setup.status = "FAILED"; // as the worker leaves it
    }
    const over = await post("retry", token);

    expect(over.status).toBe(429);
    expect(over.body).toMatchObject({ error: "RATE_LIMITED", scope: "org" });
    expect(outgoing()).toHaveLength(5);
    expect(JSON.parse(outgoing()[4][1].body)).toEqual({ orgId: org.id });
    expect((await post("retry", other.token)).status).toBe(200);
  });

  it("is not used up by a member's refused retries", async () => {
    const { org, user } = await tenant("retry", "ACTIVE", "ADMIN", false);
    const member = await seedUser({ role: "MEMBER", orgId: org.id });

    for (let i = 0; i < 6; i++) expect((await post("retry", tokenFor(member.user))).status).toBe(403);

    expect((await post("retry", tokenFor(user))).status).toBe(200);
    expectOneProvisionRequest(org.id);
  });

  it("is not used up while the organisation is overdue", async () => {
    const { org, token } = await tenant("retry", "PAST_DUE", "ADMIN", false);
    for (let i = 0; i < 6; i++) expect((await post("retry", token)).status).toBe(402);

    db.tables.organization.rows.find((o) => o.id === org.id)!.status = "ACTIVE";

    expect((await post("retry", token)).status).toBe(200);
    expectOneProvisionRequest(org.id);
  });
});

describe.each(STEPS)("POST /provisioning/%s: the rest of the gate", (step) => {
  it("says why: being deleted, or a billing problem", async () => {
    const marked = await tenant(step, "ACTIVE", "ADMIN", true);
    const overdue = await tenant(step, "PAST_DUE", "ADMIN", false);

    expect((await post(step, marked.token)).body.error).toBe("This organization is being deleted.");
    expect((await post(step, overdue.token)).body.error).toMatch(/billing/);
    expect(outgoing()).toHaveLength(0);
  });

  it("has no email-verified rule, as before CAL-071: registration continues into onboarding", async () => {
    const { org, user, token } = await tenant(step, "TRIAL", "ADMIN", false);
    db.tables.user.rows.find((u) => u.id === user.id)!.emailVerified = false;

    expect((await post(step, token)).status).toBe(200);
    expectOneProvisionRequest(org.id);
  });

  it("answers 503 and provisions nothing when the session can't be checked", async () => {
    const { token } = await tenant(step, "ACTIVE", "ADMIN", false);
    const users = db.prisma.user as unknown as { findUnique: (args: unknown) => unknown };
    const lookup = vi.spyOn(users, "findUnique").mockRejectedValueOnce(new Error("database unavailable") as never);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect((await post(step, token)).status).toBe(503);
    expect(lookup).toHaveBeenCalled();
    expect(outgoing()).toHaveLength(0);
    lookup.mockRestore();
    quiet.mockRestore();
  });
});

// Only the two provisioning routes were closed: the blocked screen still needs these.
describe.each(["PAST_DUE", "SUSPENDED", "CANCELED"] as const)("the read routes of a %s organisation", (status) => {
  it.each(["status", "billing-mode", "provisioning-status"])("GET /api/me/%s still answers 200", async (path) => {
    const { token } = await tenant("start", status, "ADMIN", false);

    expect((await call(app, "GET", `/api/me/${path}`, { token })).status).toBe(200);
  });
});
