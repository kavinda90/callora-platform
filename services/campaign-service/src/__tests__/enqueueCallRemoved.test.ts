/**
 * CAL-068 — POST /internal/enqueue-call (no login, queued calls) is gone.
 *
 * The positive control queues a job through the same app via the authenticated
 * campaign route, so a broken app or an unwired queue spy cannot pass.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const h = vi.hoisted(() => {
  const add = vi.fn(async (..._args: unknown[]) => ({ id: "job-1" }));
  const rows: Record<string, unknown> = {
    "campaign.findUnique": { id: "camp-a", organizationId: "org-a", status: "DRAFT" },
    "lead.findMany": [{ id: "lead-a", phone: "+15555550100", callAttempts: 0, consentGiven: true }],
    "campaign.updateMany": { count: 1 },
  };
  const prisma = new Proxy({} as Record<string, unknown>, {
    get: (_t, model) =>
      new Proxy({}, {
        get: (_m, method) => async () => {
          const op = `${String(model)}.${String(method)}`;
          return rows[op] ?? (op.endsWith(".findMany") ? [] : null);
        },
      }),
  });
  return { add, prisma };
});

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: h.prisma,
  checkTenantSession: async (_db: unknown, header: string | undefined) =>
    header === "Bearer org-a"
      ? { ok: true, orgStatus: "ACTIVE", user: { userId: "user-a", organizationId: "org-a", role: "ADMIN", email: "a@a.test" } }
      : { ok: false, status: 401, error: "Unauthorized" },
  getSecret: async () => "",
  buildStateDefaults: () => [],
  reserveSpend: async () => undefined,
  assertWithinQuota: async () => undefined,
  recordUsage: async () => undefined,
  QuotaError: class extends Error {},
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  makeHealthHandler: () => (_req: unknown, res: { json: (b: unknown) => void }) => res.json({ ok: true }),
  wireObservabilityFront: () => () => undefined,
}));
vi.mock("bullmq", () => ({
  Queue: class {
    add = h.add;
    on() {}
  },
  Worker: class {
    on() {}
  },
}));
vi.mock("ioredis", () => {
  class Redis {
    on() {}
    async srem() {
      return 0;
    }
  }
  return { Redis, default: Redis };
});

import { createApp } from "../app.js";

let server: Server;
let base: string;

beforeAll(async () => {
  server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => h.add.mockClear());

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("POST /internal/enqueue-call is removed", () => {
  it("404s and queues nothing for a valid-looking body", async () => {
    const res = await post("/internal/enqueue-call", {
      campaignId: "camp-a",
      organizationId: "org-a",
      leadIds: ["lead-a"],
    });

    expect(res.status).toBe(404);
    expect(await res.text()).toContain("Cannot POST");
    expect(h.add).not.toHaveBeenCalled();
  });

  it("positive control: the authenticated campaign call route still queues through this app", async () => {
    const res = await post("/api/campaigns/camp-a/call", {}, { authorization: "Bearer org-a" });

    expect(res.status).toBe(200);
    expect(h.add).toHaveBeenCalledExactlyOnceWith(
      "processCampaignCalls",
      { campaignId: "camp-a", organizationId: "org-a", leadIds: ["lead-a"], attempts: [0] },
      { jobId: expect.any(String) },
    );
  });
});
