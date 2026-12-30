/**
 * CAL-081 — the outreach call step: what each answer of calling-service does to
 * the recipient, and that nothing which happened during a step is overwritten.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { prisma } from "@callora/shared";
import { waitForReply } from "../lib/unreadReply.js";
import { outreachTick } from "../workers/outreachOrchestratorWorker.js";

const h = vi.hoisted(() => {
  process.env.CALLING_SERVICE_URL = "http://calling.test";
  return { stop: new AbortController() };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
  get stopping() {
    return h.stop.signal;
  },
}));
vi.mock("../lib/queue.js", () => ({ coldSendQueue: {} }));

type Row = Record<string, any>;
interface FakeDb {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  row(model: string, id: string): Row | undefined;
  rows(model: string): Row[];
}
const db = prisma as unknown as FakeDb;

const requests: Row[] = [];
let answer: () => Response | Promise<Response>;
const reply = (status: number, body: Row = {}) => () => Response.json(body, { status });
vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
  requests.push(JSON.parse(init.body));
  return answer();
});
afterAll(() => vi.unstubAllGlobals());

const DAY = 86_400_000;
const recipient = (id = "r1") => db.row("outreachRecipient", id)!;
const inMinutes = (id = "r1") => Math.round((recipient(id).nextActionAt.getTime() - Date.now()) / 60_000);

function seed(ids = ["r1"], sequence: Row = {}) {
  db.seed("outreachSequence", { id: "s1", organizationId: "a", status: "RUNNING", deletedAt: null, ...sequence });
  db.seed("outreachStep", { id: "st0", sequenceId: "s1", order: 3, kind: "CALL", callPrompt: "hi", callMaxDurationSec: 60, waitDays: 0, sequenceId_order: { sequenceId: "s1", order: 3 } });
  db.seed("outreachStep", { id: "st1", sequenceId: "s1", order: 4, kind: "WAIT", waitDays: 2 });
  for (const id of ids) {
    db.seed("outreachRecipient", { id, sequenceId: "s1", organizationId: "a", phone: "+15550100100", status: "ACTIVE", currentStep: 3, nextActionAt: new Date(Date.now() - 1000), vars: {} });
  }
}

beforeEach(() => {
  db.reset();
  h.stop = new AbortController();
  requests.length = 0;
  answer = reply(200, { callLogId: "call-1" });
});

const tick = () => outreachTick({} as never);

describe("outreach call step", () => {
  it("names the sequence and the step's order, and advances on 200", async () => {
    seed();
    await tick();

    expect(requests[0].source).toEqual({ kind: "outreach", recipientId: "r1", sequenceId: "s1", step: 3 });
    expect(recipient()).toMatchObject({ currentStep: 4, status: "ACTIVE", lastCallLogId: "call-1" });
    expect(recipient().nextActionAt.getTime()).toBeGreaterThan(Date.now() + DAY);
  });

  it("nobody is called while their reply is unread (CAL-031)", async () => {
    seed(["r1", "r2"]);
    await prisma.outreachRecipient.update({ where: { id: "r1" }, data: { email: "Jane@prospect.test" } });
    await waitForReply("inbound:1", "a", "jane@prospect.test");
    await tick();
    expect(requests.map((r) => r.source.recipientId)).toEqual(["r2"]);
    expect(recipient()).toMatchObject({ status: "ACTIVE", currentStep: 3 });
    expect(inMinutes()).toBe(30);
  });

  it("409 ACCEPTED: the call was made, so it advances", async () => {
    seed();
    answer = reply(409, { error: "already_handled", state: "ACCEPTED" });
    await tick();
    expect(recipient()).toMatchObject({ currentStep: 4, status: "ACTIVE" });
  });

  it.each([
    ["409 UNKNOWN", reply(409, { error: "already_handled", state: "UNKNOWN" })],
    ["504", reply(504, { error: "result_unknown" })],
  ])("%s: held, no later step", async (_label, response) => {
    seed();
    answer = response;
    await tick();
    await tick();

    expect(recipient()).toMatchObject({ status: "UNKNOWN", currentStep: 3, nextActionAt: null });
    expect(requests).toHaveLength(1);
  });

  it("outside calling hours: the same step, when they start", async () => {
    seed();
    const nextAt = new Date(Date.now() + 90 * 60_000).toISOString();
    answer = reply(409, { error: "outside_calling_hours", nextAt });
    await tick();
    await tick();
    expect(recipient()).toMatchObject({ status: "ACTIVE", currentStep: 3 });
    expect(recipient().nextActionAt.toISOString()).toBe(nextAt);
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["409 outside hours without a time", reply(409, { error: "outside_calling_hours" })],
    ["409 outside hours, already past", reply(409, { error: "outside_calling_hours", nextAt: "2020-01-01T00:00:00Z" })],
    ["409 CLAIMED", reply(409, { error: "already_handled", state: "CLAIMED" })],
    ["409 without a state", reply(409, { error: "already_handled" })],
    ["429", reply(429, { error: "busy" })],
    ["451 consent", reply(451, { error: "consent_required" })],
    ["503", reply(503, { error: "vendor_unavailable" })],
    ["503 unread list", reply(503, { error: "compliance_check_failed" })],
    ["500", reply(500)],
    [
      "no connection",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("%s: same step, five minutes later", async (_label, response) => {
    seed();
    answer = response;
    await tick();

    expect(recipient()).toMatchObject({ status: "ACTIVE", currentStep: 3 });
    expect(inMinutes()).toBe(5);
  });

  it.each([
    ["422", reply(422, { error: "call_rejected" })],
    ["451 do-not-call", reply(451, { error: "dnc_blocked" })],
  ])("%s: stopped, never asked again", async (_label, response) => {
    seed();
    answer = response;
    await tick();
    await tick();
    expect(recipient()).toMatchObject({ status: "STOPPED", currentStep: 3, nextActionAt: null });
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["the trial's call limit", "trial_call_cap_exceeded", "WORK_PAUSED_TRIAL_CALL_CAP"],
    ["the spending cap", "spend_cap_exceeded", "WORK_PAUSED_SPEND_CAP"],
    ["the plan's calls or minutes", "quota_exceeded", "WORK_PAUSED_CALL_QUOTA"],
    ["a missing company name", "ai_caller_not_set_up", "WORK_PAUSED_CALLER_NOT_SET_UP", 409],
  ])("%s pauses the sequence, and nobody else in it is tried", async (_what, error, action, status = 429) => {
    seed(["r1", "r2"]);
    answer = reply(status as number, { error });
    await tick();
    answer = reply(200, { callLogId: "call-1" }); // the customer upgrades or raises it
    await tick();
    expect(requests).toHaveLength(1);
    expect(db.row("outreachSequence", "s1")!.status).toBe("PAUSED");
    expect(db.rows("auditLog")).toEqual([expect.objectContaining({ action, entityId: "s1" })]);
    for (const id of ["r1", "r2"]) expect(recipient(id)).toMatchObject({ status: "ACTIVE", currentStep: 3 });
  });

  describe("calls that Vapi refuses for good (CAL-307)", () => {
    const refused = reply(422, { error: "call_rejected" });
    const ids = Array.from({ length: 8 }, (_, i) => `p${i}`);
    // The count outlives a test: a call that was made ends it.
    beforeEach(async () => {
      seed();
      await tick();
      db.reset();
      requests.length = 0;
    });

    it("five in a row pause the sequence, and the others stay in it", async () => {
      seed(ids);
      answer = refused;
      await tick();
      expect(requests).toHaveLength(5);
      expect(db.row("outreachSequence", "s1")!.status).toBe("PAUSED");
      expect(db.rows("auditLog")).toEqual([expect.objectContaining({ action: "WORK_PAUSED_CALLS_REFUSED", entityId: "s1" })]);
      expect(ids.map((id) => recipient(id).status)).toEqual([...Array(5).fill("STOPPED"), ...Array(3).fill("ACTIVE")]);
    });

    it("counts over several rounds, and from none after a call that was made", async () => {
      const due = (...some: string[]) =>
        some.forEach((id) => void prisma.outreachRecipient.update({ where: { id }, data: { nextActionAt: new Date(Date.now() - 1000) } }));
      seed(ids);
      await prisma.outreachRecipient.updateMany({ where: { sequenceId: "s1" }, data: { nextActionAt: null } });
      const status = () => db.row("outreachSequence", "s1")!.status;
      answer = refused;
      due("p0", "p1", "p2", "p3");
      await tick();
      answer = reply(200, { callLogId: "call-1" });
      due("p4");
      await tick();
      answer = refused;
      due("p5", "p6");
      await tick();
      expect([requests.length, status()]).toEqual([7, "RUNNING"]);
      for (const id of ["q1", "q2", "q3"]) {
        db.seed("outreachRecipient", { ...recipient("p7"), id, nextActionAt: new Date(Date.now() - 1000) });
        await tick();
      }
      expect([requests.length, status()]).toEqual([10, "PAUSED"]);
    });
  });

  it.each([
    ["replied", { status: "REPLIED", nextActionAt: null }],
    ["moved on by another copy", { currentStep: 4 }],
  ])("a recipient who %s during the call is left as is", async (_label, change) => {
    seed();
    for (const response of [reply(200), reply(504), reply(500)]) {
      db.reset();
      seed();
      let expected: Row = {};
      answer = async () => {
        await prisma.outreachRecipient.update({ where: { id: "r1" }, data: change as never });
        expected = recipient();
        return response();
      };
      await tick();
      expect(recipient()).toEqual(expected);
    }
  });

  it("starts no new step once shutting down", async () => {
    seed(["r1", "r2"]);
    answer = () => {
      h.stop.abort();
      return reply(200)();
    };

    await tick();

    expect(requests).toHaveLength(1);
    expect(recipient("r2").currentStep).toBe(3);
  });
});
