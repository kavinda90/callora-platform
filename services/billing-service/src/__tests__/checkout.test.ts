/**
 * CAL-108: a customer has one Stripe customer, one open checkout and one
 * subscription. The real routes and Stripe wrapper; Stripe is a small fake with state.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";
import { prisma } from "@callora/shared";

type Row = Record<string, any>;
const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  return {
    customers: new Map<string, string>(),
    sessions: [] as Row[],
    subs: [] as Row[],
    before: {} as Record<string, () => unknown>,
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "key-1" }));
vi.mock("stripe", () => {
  const hook = async (name: string) => void (await h.before[name]?.());
  return {
    default: class {
      customers = {
        create: async (_p: Row, o: { idempotencyKey: string }) => {
          await hook("customer");
          if (!h.customers.has(o.idempotencyKey)) h.customers.set(o.idempotencyKey, `cus_${h.customers.size + 1}`);
          return { id: h.customers.get(o.idempotencyKey) };
        },
      };
      checkout = {
        sessions: {
          create: async (p: Row) => {
            await hook("create");
            const n = h.sessions.length + 1;
            const session = { id: `cs_${n}`, created: n, mode: p.mode, customer: p.customer, status: "open", url: `https://pay.test/${n}`, line_items: p.line_items };
            h.sessions.push(session);
            return session;
          },
          list: async ({ customer, status }: Row) => {
            await hook("list");
            return { data: h.sessions.filter((s) => s.customer === customer && s.status === status).map((s) => ({ ...s })) };
          },
          expire: async (id: string) => {
            await hook("expire");
            const s = h.sessions.find((x) => x.id === id)!;
            if (s.status !== "open") throw Object.assign(new Error("not open"), { type: "StripeInvalidRequestError" });
            s.status = "expired";
          },
        },
      };
      subscriptions = {
        list: ({ customer }: Row) =>
          (async function* () {
            yield* h.subs.filter((s) => s.customer === customer && s.status !== "canceled");
          })(),
      };
      billingPortal = { sessions: { create: async ({ customer }: Row) => ({ url: `https://portal.test/${customer}` }) } };
      setupIntents = { create: async ({ customer }: Row) => ({ client_secret: `secret of ${customer}` }) };
    },
  };
});

import { createApp } from "../app.js";

const db = prisma as unknown as { reset(): void; seed(m: string, r: Row): void; rows(m: string): Row[] };
let base = "";
let close: () => void;
beforeAll(async () => {
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => {
    server.closeAllConnections();
    server.close();
  };
});
afterAll(() => close());

let org = "";
let n = 0;
beforeEach(() => {
  db.reset();
  h.customers.clear();
  h.sessions.length = 0;
  h.subs.length = 0;
  h.before = {};
  org = `org-${++n}`; // its own rate limit
  db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null });
  db.seed("user", { id: "u", organizationId: org, role: "ADMIN", tokenVersion: 0, emailVerified: true, organization: { status: "ACTIVE" } });
  db.seed("plan", { id: "p1", tier: "STARTER", stripePriceId: "price_starter" });
  db.seed("plan", { id: "p2", tier: "PRO", stripePriceId: "price_pro" });
  db.seed("subscription", { id: "s", organizationId: org, planId: "p1", status: "TRIALING", stripeCustomerId: null, stripeSubscriptionId: null });
});

async function post(path: string, body: Row = {}) {
  const token = jwt.sign({ userId: "u", organizationId: org, email: "a@acme.test", role: "ADMIN", tokenVersion: 0 }, process.env.NEXTAUTH_SECRET!);
  const res = await fetch(`${base}/api/billing${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Row };
}
const checkout = (planTier = "PRO") => post("/checkout", { planTier });
const open = () => h.sessions.filter((s) => s.status === "open").map((s) => s.id);

describe("POST /checkout", () => {
  it("a new customer gets a checkout, and the same Stripe customer for a top-up", async () => {
    expect(await checkout()).toEqual({ status: 200, body: { url: "https://pay.test/1" } });
    expect(await post("/credits/setup-intent")).toEqual({ status: 200, body: { clientSecret: "secret of cus_1" } });
    expect(h.customers.size).toBe(1);
  });

  it("uses the top-up's customer if that came first", async () => {
    db.seed("tenantProvisioning", { id: "t", organizationId: org, stripeCustomerId: "cus_topup" });
    await checkout();
    expect(h.sessions[0].customer).toBe("cus_topup");
    expect(h.customers.size).toBe(0);
  });

  it("two first requests at once make one Stripe customer", async () => {
    await Promise.all([checkout(), checkout()]);
    expect(h.customers.size).toBe(1);
  });

  it.each(["active", "trialing", "past_due", "unpaid", "paused"])("a customer with a subscription that is %s goes to the portal", async (status) => {
    db.seed("tenantProvisioning", { id: "t", organizationId: org, stripeCustomerId: "cus_a" });
    h.subs.push({ id: "sub_1", customer: "cus_a", status });
    expect(await checkout()).toEqual({ status: 200, body: { url: "https://portal.test/cus_a" } });
    expect(h.sessions).toEqual([]);
  });

  it.each(["incomplete", "incomplete_expired", "canceled"])("one that is %s doesn't stop a new checkout", async (status) => {
    db.seed("tenantProvisioning", { id: "t", organizationId: org, stripeCustomerId: "cus_a" });
    h.subs.push({ id: "sub_1", customer: "cus_a", status });
    expect((await checkout()).body.url).toBe("https://pay.test/1");
  });

  it("a second checkout closes the first, so only one can be paid", async () => {
    await checkout("STARTER");
    expect((await checkout("PRO")).body.url).toBe("https://pay.test/2");
    expect(open()).toEqual(["cs_2"]);
    // The same plan again: a page that still works, not the one just closed.
    expect((await checkout("PRO")).body.url).toBe("https://pay.test/3");
  });

  it("the first is paid just before the second closes it: no second subscription", async () => {
    await checkout();
    h.before.expire = () => {
      h.sessions[0].status = "complete";
      h.subs.push({ id: "sub_1", customer: "cus_1", status: "active" });
    };
    expect((await checkout()).status).toBe(500);
    h.before = {};
    expect((await checkout()).body.url).toBe("https://portal.test/cus_1");
    expect(open()).toEqual([]);
  });

  it("two requests at the same moment leave one page open, and both get it", async () => {
    let waiting = 0;
    let both!: () => void;
    const ready = new Promise<void>((r) => (both = r));
    // Neither sees the other's page before making its own.
    h.before.create = () => {
      if (++waiting === 2) both();
      return ready;
    };
    const [a, b] = await Promise.all([checkout("STARTER"), checkout("PRO")]);
    expect(open()).toHaveLength(1);
    const url = h.sessions.find((s) => s.status === "open")!.url;
    expect([a, b].filter((r) => r.status === 200).at(-1)!.body.url).toBe(url);
  });

  it("another organisation's subscription and pages are left alone", async () => {
    h.subs.push({ id: "sub_x", customer: "cus_x", status: "active" });
    h.sessions.push({ id: "cs_x", created: 1, mode: "subscription", customer: "cus_x", status: "open", url: "x" });
    expect((await checkout()).body.url).toBe("https://pay.test/2");
    expect(open()).toEqual(["cs_x", "cs_2"]);
  });
});
