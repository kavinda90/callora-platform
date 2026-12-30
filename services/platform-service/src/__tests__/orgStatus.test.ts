/**
 * CAL-142: lifting a suspension, or setting a status by hand, looks at the
 * subscription. Real routes and session check on a fake database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { prisma } from "@callora/shared";

vi.hoisted(() => {
  process.env.PLATFORM_JWT_SECRET = "platform-test-secret-platform-test-secret";
});
vi.mock("@callora/shared", async () => ({
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));

type Row = Record<string, any>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  after(model: string, op: string, fn: () => void): void;
  onRaw(fn: (sql: string, values: unknown[]) => unknown): void;
};

let server: Server;
let base = "";
beforeAll(async () => {
  const { default: risk } = await import("../routes/risk.js");
  const { default: organizations } = await import("../routes/organizations.js");
  const app = express();
  app.use(express.json());
  app.use("/risk", risk);
  app.use("/organizations", organizations);
  await new Promise<void>((ok) => (server = app.listen(0, "127.0.0.1", ok)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((ok) => server.close(ok)));

function seed(status: string, subscription: string | null, previousStatus?: string, marked = false) {
  db.seed("platformUser", { id: "p1", email: "p@example.com", isSuperAdmin: true });
  for (const id of ["a", "b"]) {
    db.seed("organization", { id, name: id, status, gdprDeletedAt: marked ? new Date() : null });
    if (subscription) db.seed("subscription", { id: `s-${id}`, organizationId: id, status: subscription });
  }
  if (previousStatus) {
    db.seed("auditLog", { id: "old", organizationId: "a", action: "auto_suspend_anomaly", createdAt: new Date(0), metadata: { previousStatus } });
  }
}
beforeEach(() => db.reset());

async function call(method: string, path: string, body?: Row) {
  const token = jwt.sign({ id: "p1", email: "p@example.com" }, process.env.PLATFORM_JWT_SECRET!);
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: (await res.json()) as Row };
}
const unsuspend = (body?: Row) => call("POST", "/risk/unsuspend/a", body);
const patch = (body: Row) => call("PATCH", "/organizations/a/status", body);
const orgStatus = (id = "a") => db.row("organization", id)!.status;
const audits = () => db.rows("auditLog").filter((r) => r.id !== "old");

describe("unsuspend without a status", () => {
  it.each([
    // subscription, before the suspension, becomes
    ["ACTIVE", "ACTIVE", "ACTIVE"],
    ["ACTIVE", "TRIAL", "ACTIVE"],
    ["ACTIVE", undefined, "ACTIVE"],
    ["CANCELED", "ACTIVE", "CANCELED"],
    ["CANCELED", undefined, "CANCELED"],
    ["PAST_DUE", "ACTIVE", "PAST_DUE"],
    ["TRIALING", "TRIAL", "TRIAL"],
    ["INCOMPLETE", "TRIAL", "TRIAL"],
    [null, "TRIAL", "TRIAL"],
    [null, undefined, "TRIAL"],
    [null, "SUSPENDED", "TRIAL"],
  ])("subscription %s, before %s: %s", async (subscription, before, expected) => {
    seed("SUSPENDED", subscription, before);
    const res = await unsuspend();
    expect(res.status).toBe(200);
    expect(res.body.status).toBe(expected);
    expect(orgStatus()).toBe(expected);
    expect(orgStatus("b")).toBe("SUSPENDED");
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({ actorId: "p1", organizationId: "a", metadata: { restoredTo: expected, subscriptionStatus: subscription, confirmed: false } });
  });

  it("answers 409 for an organisation that isn't suspended, 404 for an unknown one", async () => {
    seed("CANCELED", "CANCELED");
    expect((await unsuspend()).status).toBe(409);
    expect(orgStatus()).toBe("CANCELED");
    expect((await call("POST", "/risk/unsuspend/nobody")).status).toBe(404);
    expect(audits()).toEqual([]);
  });

  it("holds the subscription before anything is read, so a Stripe event waits", async () => {
    seed("SUSPENDED", "ACTIVE", "ACTIVE");
    const locks: unknown[] = [];
    db.onRaw((sql, values) => {
      locks.push([sql, values]);
      // What an event saved just before the lock.
      void prisma.subscription.update({ where: { id: "s-a" }, data: { status: "CANCELED" } });
      void prisma.organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } });
      return [];
    });
    expect((await unsuspend()).status).toBe(409); // The deletion mark is seen, too.
    expect(locks).toEqual([[expect.stringMatching(/FROM "Subscription" WHERE "organizationId" = \? FOR UPDATE/), ["a"]]]);
    expect(orgStatus()).toBe("SUSPENDED");
  });

  it.each([
    ["the deletion mark", { gdprDeletedAt: new Date() }],
    ["another status", { status: "CANCELED" as const }],
  ])("writes nothing over %s saved after the read", async (_name, data) => {
    seed("SUSPENDED", "ACTIVE", "ACTIVE");
    db.after("organization", "findUnique", () => void prisma.organization.update({ where: { id: "a" }, data }));
    expect((await unsuspend()).status).toBe(409);
    expect(orgStatus()).toBe("status" in data ? "CANCELED" : "SUSPENDED");
    expect(audits()).toEqual([]);
  });

  it("uses the newest suspension of this organisation", async () => {
    seed("SUSPENDED", null, "ACTIVE");
    const suspension = (id: string, organizationId: string, at: number, previousStatus: string) =>
      db.seed("auditLog", { id, organizationId, action: "auto_suspend_anomaly", createdAt: new Date(at), metadata: { previousStatus } });
    suspension("newer", "a", 1000, "PAST_DUE");
    suspension("other", "b", 2000, "ACTIVE");
    expect((await unsuspend()).body.status).toBe("PAST_DUE");
  });

  it("counts a cancellation saved just before the organisation is locked", async () => {
    seed("SUSPENDED", "ACTIVE", "ACTIVE");
    db.after("organization", "updateMany", () =>
      void prisma.subscription.update({ where: { id: "s-a" }, data: { status: "CANCELED" } }));
    await unsuspend();
    expect(orgStatus()).toBe("CANCELED");
  });
});

describe.each(["CANCELED", "PAST_DUE"])("opening the app with a %s subscription", (subscription) => {
  it.each([
    ["unsuspend", unsuspend],
    ["patch", patch],
  ])("%s needs the operator's confirmation", async (_name, change) => {
    seed("SUSPENDED", subscription);
    const res = await change({ status: "ACTIVE" });
    expect(res).toMatchObject({ status: 409, body: { error: "subscription_mismatch", subscriptionStatus: subscription } });
    expect(orgStatus()).toBe("SUSPENDED");
    expect(audits()).toEqual([]);

    expect((await change({ status: "ACTIVE", confirm: true })).status).toBe(200);
    expect(orgStatus()).toBe("ACTIVE");
    expect(audits()[0].metadata).toMatchObject({ subscriptionStatus: subscription, confirmed: true });
  });

  it.each([
    ["unsuspend", unsuspend],
    ["patch", patch],
  ])("%s refuses a trial, also with confirmation (CAL-076)", async (_name, change) => {
    seed("SUSPENDED", subscription);
    expect(await change({ status: "TRIAL", confirm: true })).toMatchObject({ status: 409, body: { error: "trial_not_possible" } });
    expect([orgStatus(), audits()]).toEqual(["SUSPENDED", []]);
  });
});

it.each([
  ["unsuspend", unsuspend],
  ["patch", patch],
])("%s accepts only true or false as confirmation", async (_name, change) => {
  seed("SUSPENDED", "CANCELED");
  for (const confirm of ["true", 1, "yes"]) {
    expect((await change({ status: "ACTIVE", confirm })).status).toBe(400);
  }
  expect(orgStatus()).toBe("SUSPENDED");
});

describe("PATCH /organizations/:id/status", () => {
  it.each(["TRIAL", "ACTIVE", "PAST_DUE", "SUSPENDED", "CANCELED"])("sets %s", async (status) => {
    seed("ACTIVE", "ACTIVE");
    expect((await patch({ status, reason: "asked" })).body.status).toBe(status);
    expect(orgStatus("b")).toBe("ACTIVE");
    expect(audits()[0].metadata).toMatchObject({ from: "ACTIVE", to: status, reason: "asked" });
  });

  it.each(["SUSPENDED", "CANCELED", "PAST_DUE"])("closing with %s never needs confirmation", async (status) => {
    seed("ACTIVE", "CANCELED");
    expect((await patch({ status })).status).toBe(200);
  });

  it("answers 404 for an unknown organisation", async () => {
    seed("ACTIVE", null);
    expect((await call("PATCH", "/organizations/nobody/status", { status: "ACTIVE" })).status).toBe(404);
  });
});

it("neither route touches an organisation that is being deleted", async () => {
  seed("SUSPENDED", "ACTIVE", "ACTIVE", true);
  expect((await unsuspend()).status).toBe(409);
  expect((await patch({ status: "ACTIVE", confirm: true })).status).toBe(409);
  expect(orgStatus()).toBe("SUSPENDED");
  expect(audits()).toEqual([]);
});

describe("TRIAL by hand (CAL-076)", () => {
  const ended = () => {
    seed("PAST_DUE", "TRIALING");
    void prisma.subscription.updateMany({ where: {}, data: { trialEndsAt: new Date(Date.now() - 1000) } });
  };
  const endsIn = (id: string) => Math.round((db.row("subscription", `s-${id}`)!.trialEndsAt.getTime() - Date.now()) / 86_400_000) + 0;

  it("with 14 days: open for 14 days, recorded, and only this customer", async () => {
    ended();
    expect((await patch({ status: "TRIAL", trialDays: 14 })).status).toBe(200);
    expect([orgStatus(), endsIn("a"), orgStatus("b"), endsIn("b")]).toEqual(["TRIAL", 14, "PAST_DUE", 0]);
    expect(audits()).toMatchObject([{ metadata: { from: "PAST_DUE", to: "TRIAL", trialDays: 14 } }]);
  });

  it("without days on a trial that is over: 409, nothing changes", async () => {
    ended();
    expect(await patch({ status: "TRIAL" })).toMatchObject({ status: 409, body: { error: "trial_ended" } });
    expect([orgStatus(), audits()]).toEqual(["PAST_DUE", []]);
  });

  it.each([
    { status: "TRIAL", trialDays: 0 },
    { status: "TRIAL", trialDays: 31 },
    { status: "TRIAL", trialDays: 1.5 },
    { status: "ACTIVE", trialDays: 14 },
  ])("refuses %o", async (body) => {
    ended();
    expect((await patch(body)).status).toBe(400);
    expect(endsIn("a")).toBe(0);
  });
});

it("the list and the page of a customer leave out who was removed from the team (CAL-259)", async () => {
  seed("ACTIVE", null);
  db.seed("user", { id: "u1", organizationId: "a", name: "Here", role: "ADMIN" });
  db.seed("user", { id: "u2", organizationId: "a", name: "Gone", role: "VIEWER", deletedAt: new Date() });
  const list = await call("GET", "/organizations");
  expect(list.status).toBe(200);
  expect((list.body as unknown as Row[]).find((o) => o.id === "a")!._count.users).toBe(1);
  const page = await call("GET", "/organizations/a");
  expect(page.status).toBe(200);
  expect(page.body.users.map((u: Row) => u.id)).toEqual(["u1"]);
});
