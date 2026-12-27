/**
 * CAL-231 — the daily cost report is saved for calls without a campaign, prompt
 * variant or area code. Prisma refuses an upsert whose unique key holds a null.
 */
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  aggregate: [] as Record<string, unknown>[],
  saved: [] as Record<string, unknown>[],
}));
vi.mock("@callora/shared", () => {
  const answer = async () => h.aggregate;
  return {
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    prisma: {
      organization: { findMany: async () => [{ id: "org-a" }] },
      $queryRaw: answer,
      $queryRawUnsafe: answer,
      campaignCostRollup: {
        updateMany: async ({ where, data }: { where: Record<string, unknown>; data: object }) => {
          const rows = h.saved.filter((row) =>
            Object.entries(where).every(([k, v]) => (v instanceof Date ? +v === +(row[k] as Date) : v === row[k])),
          );
          rows.forEach((row) => Object.assign(row, data));
          return { count: rows.length };
        },
        create: async ({ data }: { data: Record<string, unknown> }) => h.saved.push({ ...data }),
      },
    },
  };
});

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
