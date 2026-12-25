// CAL-073: Stripe errors caught in the webhook and the dunning worker are logged
// by kind only. The error itself can hold part of the platform key.
import { beforeEach, expect, it, vi } from "vitest";
import { inspect } from "node:util";

const h = vi.hoisted(() => {
  // Every write "changes one row", so the event is claimed and saved.
  const row = async () => ({ count: 1 });
  const model = () => new Proxy({}, { get: () => row });
  const prisma: unknown = new Proxy(
    {},
    {
      get: (_t, name) => {
        if (name === "then") return undefined;
        return name === "$transaction" ? (fn: (tx: unknown) => unknown) => fn(prisma) : model();
      },
    },
  );
  return { fail: vi.fn(), event: null as unknown, lines: [] as unknown[], prisma };
});
vi.mock("@callora/shared", async () => {
  const log = (...a: unknown[]) => void h.lines.push(a);
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: h.prisma,
    logger: { info: () => undefined, warn: log, error: log, debug: () => undefined },
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
  };
});
vi.mock("../config.js", () => ({ getServiceSecret: async () => "key-1" }));
vi.mock("stripe", () => ({
  default: class {
    // The webhook's own read works; the one that expands the metered items fails.
    subscriptions = {
      retrieve: (id: string, params?: { expand?: string[] }) =>
        params?.expand || !h.event ? h.fail(id) : Promise.resolve({ id, status: "past_due", current_period_end: 1 }),
      cancel: h.fail,
    };
    invoices = { pay: h.fail };
    webhooks = { constructEvent: () => h.event };
  },
}));

import { webhookHandler } from "../routes/billing.js";
import { processOneDunningRow } from "../workers/dunningWorker.js";

const HINT = "abcd****wxyz";

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubGlobal("fetch", async () => new Response("{}"));
  h.lines.length = 0;
  h.fail.mockReset().mockRejectedValue(
    Object.assign(new Error(`Invalid API Key provided: ${HINT}`), {
      type: "StripeAuthenticationError",
      requestId: "req_1",
      raw: { message: HINT },
    }),
  );
  for (const m of ["error", "warn"] as const) vi.spyOn(console, m).mockImplementation((...a) => void h.lines.push(a));
});

function expectLoggedByKind() {
  expect(h.fail).toHaveBeenCalled();
  const text = inspect(h.lines, { depth: 12, showHidden: true });
  expect(text).toContain("StripeAuthenticationError");
  expect(text).not.toContain(HINT);
}

it("the webhook, when the metered items can't be attached", async () => {
  h.event = {
    id: "evt_1",
    type: "customer.subscription.updated",
    data: { object: { id: "sub_1", status: "past_due", current_period_end: 1, metadata: { organizationId: "org-a" } } },
  };
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), send: vi.fn() };
  await webhookHandler({ headers: { "stripe-signature": "s" }, body: Buffer.from("{}") } as never, res as never);
  expect(res.json).toHaveBeenCalledWith({ received: true });
  expectLoggedByKind();
});

it("the dunning worker, when the card retry and the cancellation fail", async () => {
  const row = { id: "d1", organizationId: "org-a", invoiceId: "in_1", subscriptionId: "sub_1", amountDueCents: 100, currency: "usd" };
  await processOneDunningRow({ ...row, status: "ACTIVE", attempt: 1 } as never); // card retry
  await processOneDunningRow({ ...row, status: "SUSPENDED", attempt: 4 } as never); // cancellation
  expect(h.fail).toHaveBeenCalledWith("sub_1");
  expect(h.fail).toHaveBeenCalledWith("in_1");
  expectLoggedByKind();
});
