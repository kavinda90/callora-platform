/** CAL-232 — the analytics answer holds nothing about what calls cost Callora. */
import { expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";

const h = vi.hoisted(() => ({ asked: [] as unknown[], sql: [] as string[] }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: {
    $queryRaw: async (sql: TemplateStringsArray) => {
      h.sql.push(sql.join("?"));
      return [{ date: new Date("2026-12-01T00:00:00Z"), count: 3 }];
    },
    callLog: {
      groupBy: async (args: unknown) => (h.asked.push(args), [{ status: "COMPLETED", _count: { status: 3 } }]),
      aggregate: async (args: unknown) => (h.asked.push(args), { _avg: { duration: 61.4 } }),
    },
    lead: { count: async (args: unknown) => (h.asked.push(args), 4) },
    campaign: {
      findMany: async (args: unknown) => (
        h.asked.push(args),
        [{ id: "c", name: "C", status: "RUNNING", leads: [{ status: "QUALIFIED", calls: [{ duration: 60 }, { duration: 30 }] }] }]
      ),
    },
  },
}));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { organizationId: "org-a" };
    next();
  },
}));

import router from "../routes/analytics.js";

it("answers with calls, durations and results, for the caller's organisation", async () => {
  const server = express().use("/", router).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  const text = await res.text();
  server.close();
  expect(res.status).toBe(200);
  expect(JSON.parse(text)).toEqual({
    callVolume: [{ date: "2026-12-01", count: 3 }],
    outcomeDistribution: [{ status: "COMPLETED", count: 3 }],
    funnel: { total: 4, called: 4, qualified: 4 },
    campaigns: [
      { id: "c", name: "C", status: "RUNNING", totalCalls: 2, qualifiedLeads: 1, totalLeads: 1, conversionRate: 100, avgDuration: 45 },
    ],
    avgCallDuration: 61,
  });
  expect(JSON.stringify(h.asked) + h.sql.join()).not.toMatch(/cost/i);
  for (const args of h.asked) expect(JSON.stringify(args)).toContain('"organizationId":"org-a"');
});
