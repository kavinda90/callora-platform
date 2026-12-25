/**
 * CAL-070: auth-service and an organisation that is being deleted. `requireAuth`
 * routes answer 402. The `/api/me` routes use `requireAuthAnyOrgStatus`, which
 * has no status rule, but refuses every write for a marked organisation.
 */
import { describe, it, expect } from "vitest";
import { buildApp, call } from "./helpers/http";
import { seedUser, tokenFor } from "./helpers/fixtures";
import { db } from "./helpers/fakeDb";

const app = buildApp();
const PROMPT = "p".repeat(60);

async function tenant(marked: boolean) {
  const { org, user } = await seedUser();
  const row = db.tables.organization.rows.find((o) => o.id === org.id)!;
  row.aiSystemPrompt = PROMPT;
  row.gdprDeletedAt = marked ? new Date("2026-12-25T00:00:00.000Z") : null;
  await db.prisma.tenantProvisioning.create({
    data: { organizationId: org.id, status: "PENDING", defaultPaymentMethodId: "pm_1" },
  });
  return { row, token: tokenFor(user, { tokenVersion: user.tokenVersion }) };
}

describe("POST /api/developer/keys", () => {
  it.each([
    ["marked: 402 and no key", true, 402, 0],
    ["control: not marked, a key is created", false, 201, 1],
  ])("%s", async (_name, marked, status, keys) => {
    const { token } = await tenant(marked);
    const res = await call(app, "POST", "/api/developer/keys", { token, body: { name: "CI" } });
    expect(res.status).toBe(status);
    expect(db.tables.publicApiKey.rows).toHaveLength(keys);
  });
});

// D-011: "while a deletion is unfinished, everyone in the organisation is locked
// out, except an admin on the data page".
describe("writes under /api/me for a marked organisation", () => {
  const profile = { aiCallerName: "Sam", aiCallerCompany: "Acme", aiSystemPrompt: "q".repeat(60) };
  const send = (token: string) => call(app, "PATCH", "/api/me/business-profile", { token, body: profile });
  const start = (token: string) => call(app, "POST", "/api/me/provisioning/start", { token, body: {} });
  const provisionRequests = () =>
    (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((c) => String(c[0]).includes("/numbers/provision"));

  it("control: not marked, the profile is saved and provisioning starts", async () => {
    const { row, token } = await tenant(false);
    expect((await send(token)).status).toBe(200);
    expect(row.aiCallerName).toBe("Sam");
    expect((await start(token)).status).toBe(200);
    expect(provisionRequests()).toHaveLength(1);
  });

  it("PATCH /business-profile changes nothing", async () => {
    const { row, token } = await tenant(true);
    expect((await send(token)).status).toBe(402);
    expect(row.aiCallerName).not.toBe("Sam");
  });

  it("GET /status still answers", async () => {
    const { token } = await tenant(true);
    expect((await call(app, "GET", "/api/me/status", { token })).status).toBe(200);
  });

  it.each(["start", "retry"])("POST /provisioning/%s asks calling-service for nothing", async (step) => {
    const { token } = await tenant(true);
    await db.prisma.tenantProvisioning.updateMany({ data: { status: step === "retry" ? "FAILED" : "PENDING", updatedAt: new Date() } });
    expect((await call(app, "POST", `/api/me/provisioning/${step}`, { token, body: {} })).status).toBe(402);
    expect(provisionRequests()).toHaveLength(0);
  });
});
