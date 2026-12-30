/** CAL-308 — starting, stopping and changing a campaign leaves a row in the customer's audit log. */
import { beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import router from "../routes/campaigns.js";

const h = vi.hoisted(() => ({ operator: false, start: vi.fn(), followUps: vi.fn() }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
  reserveSpend: vi.fn(async () => undefined),
}));
vi.mock("../lib/campaignRun.js", () => ({ RUN_RESERVATION_CENTS: 50, startable: () => ({}), startCampaignRun: h.start }));
vi.mock("../lib/followUpRun.js", () => ({ dueFollowUps: vi.fn(), runFollowUps: h.followUps }));
vi.mock("../lib/queue.js", () => ({ callQueue: {} }));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: "a", role: "ADMIN", ...(h.operator && { impersonatedBy: "op" }) };
    next();
  },
}));

type Row = Record<string, any>;
const db = prisma as unknown as { reset(): void; seed(m: string, ...r: Row[]): void; rows(m: string): Row[]; failOnce(m: string, op: string, e?: Error): void };
const call = async (method: string, path: string, body?: Row): Promise<{ status: number }> =>
  (await vi.importActual<any>("../../../../tests/_helpers/tenantDb")).call(router, method, path, body ?? {});
const rows = () => db.rows("auditLog").map((r) => [r.action, r.organizationId, r.actorId, r.entityId, r.metadata]);

beforeEach(() => {
  h.operator = false;
  h.start.mockReset().mockResolvedValue("job-1");
  h.followUps.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  db.reset();
  for (const o of ["a", "b"]) {
    db.seed("organization", { id: o });
    db.seed("campaign", { id: `c-${o}`, organizationId: o, status: "DRAFT", name: "SECRET-name", deletedAt: null });
    db.seed("lead", { id: `l-${o}`, organizationId: o, campaignId: `c-${o}`, phone: "4165550100", consentGiven: true, score: 1, createdAt: new Date(), callAttempts: 0, deletedAt: null });
  }
});

it("start, stop, follow-ups and settings", async () => {
  expect((await call("POST", "/c-a/call?force=true")).status).toBe(200);
  expect((await call("POST", "/c-a/cancel")).status).toBe(200);
  expect((await call("POST", "/c-a/followups")).status).toBe(200);
  expect((await call("PATCH", "/c-a/followup-settings", { maxRetryAttempts: 2 })).status).toBe(200);
  expect(rows()).toEqual([
    ["CAMPAIGN_START", "a", "u", "c-a", { diff: { leads: 1 } }],
    ["CAMPAIGN_STOP", "a", "u", "c-a", undefined],
    ["CAMPAIGN_FOLLOWUPS_START", "a", "u", "c-a", undefined],
    ["CAMPAIGN_UPDATE", "a", "u", "c-a", { diff: { fields: ["maxRetryAttempts"] } }],
  ]);
  expect(JSON.stringify(rows())).not.toMatch(/SECRET|4165550100/);
});

it("a new campaign, without its name", async () => {
  expect((await call("POST", "/", { name: "SECRET" })).status).toBe(201);
  expect(rows()).toEqual([["CAMPAIGN_CREATE", "a", "u", db.rows("campaign").at(-1)!.id, undefined]]);
});

it("nothing changed: no row", async () => {
  expect((await call("PATCH", "/c-a/followup-settings", {})).status).toBe(200);
  for (let i = 0; i < 2; i++) expect((await call("POST", "/c-a/cancel")).status).toBe(200);
  expect(rows().map(([action]) => action)).toEqual(["CAMPAIGN_STOP"]);
});

it("another customer's campaign, or a start that didn't happen: no row", async () => {
  for (const path of ["/c-b/call?force=true", "/c-b/cancel", "/c-b/followups"]) expect((await call("POST", path)).status, path).toBe(404);
  // It was started by another request meanwhile.
  h.start.mockResolvedValue(null);
  expect((await call("POST", "/c-a/call?force=true")).status).toBe(400);
  expect(rows()).toEqual([]);
});

it("an operator is marked, and a row that can't be written doesn't undo the stop", async () => {
  h.operator = true;
  await call("POST", "/c-a/cancel");
  expect(db.rows("auditLog")[0]).toMatchObject({ metadata: { byOperator: true }, target: "operator:op" });
  db.rows("campaign")[0].status = "RUNNING";
  db.failOnce("auditLog", "create", new Error("down"));
  expect((await call("POST", "/c-a/cancel")).status).toBe(200);
  expect(db.rows("campaign")[0].status).toBe("CANCELLED");
});
