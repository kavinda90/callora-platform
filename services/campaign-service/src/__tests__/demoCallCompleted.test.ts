/**
 * CAL-208 — the `callCompleted` job of a demo's lead: qualified once, then marked
 * as called, with no milestone, email or retry. Each has the same case for an
 * ordinary lead, which still gets all of them.
 *
 * The real worker and claims on a fake database that honours query filters.
 * `fetch` stands in for lead-service and notification-service; the stand-in for
 * lead-service changes the lead only as `/internal/qualify` does.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { prisma } from "@callora/shared";
import { callCompletedWorker } from "../workers/callCompletedWorker.js";

const h = vi.hoisted(() => {
  process.env.LEAD_SERVICE_URL = "http://lead.test";
  process.env.NOTIFICATION_SERVICE_URL = "http://notification.test";
  return { progress: vi.fn(async (..._a: unknown[]) => undefined) };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  ...(await vi.importActual<object>("../../../../shared/src/claims/index")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../lib/queue.js", () => ({ publishCampaignProgress: h.progress }));

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  lead: { update(args: Row): Promise<unknown> };
}
const db = prisma as unknown as FakeDb;

const qualifies: Row[] = [];
const emails: Row[] = [];
let answer: { status: "QUALIFIED" | "CALLED"; interestScore: number };
let qualifyStatus = 200;
vi.stubGlobal("fetch", async (url: any, init?: any) => {
  const body = JSON.parse(init?.body ?? "{}");
  if (!String(url).endsWith("/internal/qualify")) {
    emails.push(body);
    return Response.json({ ok: true });
  }
  qualifies.push(body);
  if (qualifyStatus !== 200) return Response.json({ error: "x" }, { status: qualifyStatus });
  // lead-service makes only a CALLED lead QUALIFIED, and keeps the score.
  const lead = db.row("lead", body.leadId)!;
  await db.lead.update({
    where: { id: body.leadId },
    data: {
      interestScore: answer.interestScore,
      ...(lead.status === "CALLED" && { status: answer.status }),
    },
  });
  return Response.json({ summary: "keen", ...answer });
});

for (const m of ["log", "warn", "error", "info"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function seed(campaign: "__DEMO__" | "Spring", lead: Row = {}, call: Row = {}, campaignOf = "a") {
  db.seed("campaign", { id: "camp", organizationId: campaignOf, name: campaign, maxRetryAttempts: 3, retryDelayHours: 24 });
  db.seed("lead", {
    id: "l1", organizationId: "a", campaignId: "camp", businessName: "Biz", phone: "+15550001111",
    status: campaign === "__DEMO__" ? "NEW" : "CALLED", callAttempts: 1, doNotCall: false, deletedAt: null, ...lead,
  });
  db.seed("callLog", {
    createdAt: new Date(),
    id: "c1", leadId: "l1", status: "COMPLETED", transcript: "User: yes", vapiCallId: "v1", summary: null, ...call,
  });
  db.seed("contactAttempt", {
    id: "att", organizationId: "a", leadId: "l1", channel: "CALL", state: "ACCEPTED", vendorId: "v1", units: 1,
    destination: "+15550001111",
    campaignId: campaign === "__DEMO__" ? null : "camp",
    // Even with a campaign call's key, a demo must not be re-armed.
    stepKey: "lead:l1:1",
  });
}

beforeEach(() => {
  db.reset();
  db.seed("organization", { id: "a", status: "ACTIVE", gdprDeletedAt: null, obFirstQualifiedAt: null });
  db.seed("user", { id: "u", organizationId: "a", role: "ADMIN", email: "owner@example.test", name: "O", emailVerified: true });
  qualifies.length = 0;
  emails.length = 0;
  h.progress.mockClear();
  qualifyStatus = 200;
  // A verdict that sends the email for any other lead.
  answer = { status: "QUALIFIED", interestScore: 9 };
});

const run = () => callCompletedWorker({ data: { vapiCallId: "v1", callLogId: "c1", leadId: "l1" } } as never);
const lead = () => db.row("lead", "l1")!;
const milestone = () => db.row("organization", "a")!.obFirstQualifiedAt;

describe("a demo's lead", () => {
  it("is qualified once for two jobs, ends CALLED, with no email or milestone", async () => {
    seed("__DEMO__");
    await run();
    await run();
    expect(qualifies).toEqual([{ leadId: "l1", organizationId: "a", transcript: "User: yes", callLogId: "c1" }]);
    expect(db.rows("contactAttempt").filter((a) => a.stepKey === "after-call:c1")).toEqual([
      expect.objectContaining({ organizationId: "a", state: "ACCEPTED", units: 0 }),
    ]);
    // CALLED and not QUALIFIED: the status was set after the qualification.
    expect(lead()).toMatchObject({ status: "CALLED", interestScore: 9 });
    expect(db.row("callLog", "c1")!.summary).toBe("keen");
    expect(emails).toEqual([]);
    expect(milestone()).toBeNull();
  });

  it("control: an ordinary lead is qualified, with the email and the milestone", async () => {
    seed("Spring");
    await run();
    await run();
    expect(qualifies).toHaveLength(1);
    expect(lead().status).toBe("QUALIFIED");
    expect(emails).toHaveLength(1);
    expect(milestone()).toBeInstanceOf(Date);
  });

  it("a lead wrongly linked to another customer's campaign: the email doesn't name it, and that campaign hears nothing", async () => {
    seed("Spring");
    await run();
    expect(JSON.stringify(emails)).toContain("Spring");
    expect(h.progress).toHaveBeenCalledTimes(1);

    // The same again, with the campaign of another customer (CAL-120).
    db.reset();
    db.seed("organization", { id: "a", status: "ACTIVE", gdprDeletedAt: null, obFirstQualifiedAt: null });
    db.seed("user", { id: "u", organizationId: "a", role: "ADMIN", email: "owner@example.test", name: "O", emailVerified: true });
    emails.length = 0;
    h.progress.mockClear();
    seed("Spring", {}, {}, "b");
    await run();
    expect(emails).toHaveLength(1);
    expect(JSON.stringify(emails)).not.toMatch(/Spring|campaigns\/camp/);
    expect(h.progress).not.toHaveBeenCalled();
  });

  it.each(["NO_ANSWER", "VOICEMAIL", "FAILED"])("%s: CALLED, and not due again", async (status) => {
    seed("__DEMO__", {}, { status, transcript: null });
    await run();
    expect(lead()).toMatchObject({ status: "CALLED" });
    expect(lead().nextCallAt).toBeUndefined();
    expect(qualifies).toEqual([]);
  });

  it.each(["NO_ANSWER", "VOICEMAIL"])("control: an ordinary lead with %s is due again", async (status) => {
    seed("Spring", {}, { status, transcript: null });
    await run();
    expect(lead()).toMatchObject({ status: "PENDING_RETRY", nextCallAt: expect.any(Date) });
  });

  it("control: an ordinary FAILED call marks its lead CALLED", async () => {
    seed("Spring", { status: "FAILED" }, { status: "FAILED", transcript: null });
    await run();
    expect(lead().status).toBe("CALLED");
  });

  it.each(["COMPLETED", "NO_ANSWER", "VOICEMAIL", "FAILED"])("DO_NOT_CALL stays after %s", async (status) => {
    seed("__DEMO__", { status: "DO_NOT_CALL", doNotCall: true }, { status });
    await run();
    expect(lead()).toMatchObject({ status: "DO_NOT_CALL", doNotCall: true });
    expect(emails).toEqual([]);
  });

  it("a lead-service that is away: the job fails, and the next one qualifies", async () => {
    seed("__DEMO__");
    qualifyStatus = 503;
    await expect(run()).rejects.toThrow("qualification unavailable");
    qualifyStatus = 200;
    await run();
    expect(lead()).toMatchObject({ status: "CALLED", interestScore: 9 });
    expect(qualifies).toHaveLength(2);
  });

  it("of a closed organisation: nothing is asked or written", async () => {
    seed("__DEMO__");
    db.reset();
    db.seed("organization", { id: "a", status: "ACTIVE", gdprDeletedAt: new Date() });
    seed("__DEMO__");
    await run();
    expect(qualifies).toEqual([]);
    expect(lead().status).toBe("NEW");
  });
});
