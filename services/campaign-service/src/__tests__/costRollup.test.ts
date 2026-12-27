/**
 * CAL-231 — the daily cost report is saved for calls without a campaign, prompt
 * variant or area code. Prisma refuses an upsert whose unique key holds a null.
 */
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  aggregate: [] as Record<string, unknown>[],
  saved: [] as Record<string, unknown>[],
  selected: [] as string[],
}));
vi.mock("@callora/shared", async () => {
  const prisma: Record<string, unknown> = {
      organization: { findMany: async () => [{ id: "org-a" }] },
      $queryRaw: async () => h.aggregate,
      $executeRaw: async () => 1,
      $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
      campaignCostRollup: {
        updateMany: async ({ where, data }: { where: Record<string, unknown>; data: object }) => {
          const rows = h.saved.filter((row) =>
            Object.entries(where).every(([k, v]) => (v instanceof Date ? +v === +(row[k] as Date) : v === row[k])),
          );
          rows.forEach((row) => Object.assign(row, data));
          return { count: rows.length };
        },
        create: async ({ data }: { data: Record<string, unknown> }) => h.saved.push({ ...data }),
        findMany: async ({ select }: { select?: object }) => (h.selected.push(...Object.keys(select ?? { everything: true })), []),
      },
  };
  return {
    ...(await vi.importActual<object>("@callora/shared")), prisma, logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } };
});
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: { user?: object }, _res: unknown, next: () => void) => ((req.user = { organizationId: "org-a" }), next()),
}));

import express from "express";
import type { AddressInfo } from "node:net";
import analytics from "../routes/analytics.js";
import { costRollupWorker } from "../workers/costRollupWorker.js";

const calls = (campaignId: string | null, areaCode: string | null, callsTotal: bigint) => ({
  campaignId, areaCode, promptVariantId: null, callsTotal, callsConnected: 0n, callsQualified: 0n, callsBooked: 0n,
  vapiCostCents: 5n * callsTotal, geminiTokensIn: 0n, geminiTokensOut: 0n,
});

beforeEach(() => (h.saved.length = 0));

it("one row per group, also with empty parts, and the job again only updates them", async () => {
  h.aggregate = [calls("c1", null, 1n), calls("c1", "415", 1n), calls(null, null, 2n)];
  await expect(costRollupWorker({} as never)).resolves.toEqual({ days: 1, rows: 3 });
  h.aggregate[0] = calls("c1", null, 4n);
  await costRollupWorker({} as never);

  expect(h.saved.map((r) => [r.organizationId, r.campaignId, r.areaCode, r.callsTotal, r.vapiCostCents])).toEqual([
    ["org-a", "c1", null, 4, 20],
    ["org-a", "c1", "415", 1, 5],
    ["org-a", null, null, 2, 10],
  ]);
});

it("customers don't see what the vendors charge us", async () => {
  h.aggregate = [{ day: new Date(0), calls: 3n, qualified: 1n, booked: 0n, vapi: 15n, tokens: 9n }];
  const server = express().use(analytics).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const daily = await (await fetch(`${url}/cost/daily`)).json();
    expect(daily.items).toEqual([{ day: new Date(0).toISOString(), calls: 3, qualified: 1, booked: 0 }]);
    expect((await fetch(`${url}/cost`)).status).toBe(200);
    expect(h.selected).toContain("callsTotal");
    expect(h.selected.join()).not.toMatch(/cost|token|rental|everything/i);
  } finally {
    server.close();
  }
});
