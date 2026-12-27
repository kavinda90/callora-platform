/** CAL-147 — deleting a sequence step moves the people waiting at it to the next one. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { prisma } from "@callora/shared";
import { outreachTick } from "../workers/outreachOrchestratorWorker.js";
import { coldStepKey, outreachStepKey } from "../lib/emailClaim.js";
import { coldSequenceTick } from "../workers/coldSequenceTickWorker.js";

const h = vi.hoisted(() => {
  process.env.CALLING_SERVICE_URL = "http://calling.test";
  return { add: vi.fn(async (..._args: unknown[]) => ({})) };
});
vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../lib/queue.js", () => ({ coldSendQueue: { add: h.add } }));
vi.mock("../lib/pauseBlockedOrgs.js", async (original) => ({
  ...(await original<object>()),
  pauseBlockedOrgs: async () => undefined,
}));
vi.mock("../lib/coldSending.js", async (original) => ({
  ...(await original<object>()),
  coldSendingEnabled: () => true,
}));

type Row = Record<string, any>;
/** The fake database takes any status, the real one doesn't. */
const statuses = (name: string) =>
  new RegExp(`^enum ${name} \\{([^}]*)\\}`, "m")
    .exec(readFileSync(join(__dirname, "../../../../shared/src/prisma/schema.prisma"), "utf8"))![1]
    .match(/^\s*[A-Z_]+/gm)!
    .map((s) => s.trim());
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  row(model: string, id: string): Row | undefined;
};
const call = vi.fn(async () => Response.json({ callLogId: "c1" }));
vi.stubGlobal("fetch", call);
afterAll(() => vi.unstubAllGlobals());

const DAY = 86_400_000;
const ALWAYS = { sendingDays: [1, 2, 3, 4, 5, 6, 7], sendingStartHour: 0, sendingEndHour: 24, defaultTimezone: "UTC" };

const KINDS = [
  { kind: "cold", tick: () => coldSequenceTick({} as never), sequence: "coldSequence", step: "coldSequenceStep", recipient: "coldRecipient", due: "nextSendAt", ran: h.add, held: "ACTIVE", statusEnum: "ColdRecipientStatus", keys: [coldStepKey("r1", 1)] },
  { kind: "outreach", tick: () => outreachTick({} as never), sequence: "outreachSequence", step: "outreachStep", recipient: "outreachRecipient", due: "nextActionAt", ran: call, held: "UNKNOWN", statusEnum: "OutreachRecipientStatus", keys: ["outreach:s1:1:+12025550123", outreachStepKey("s1", 1, "p@example.test")] },
];

describe.each(KINDS)("$kind sequence", ({ tick, sequence, step, recipient, due, ran, held, statusEnum, keys }) => {
  /** Waiting at step 1, due `daysAgo` days ago; steps 0 and those given exist. */
  function seed(steps: Row[], daysAgo = 0) {
    db.seed(sequence, { id: "s1", organizationId: "a", name: "S", status: "RUNNING", deletedAt: null, ...ALWAYS });
    for (const s of [{ order: 0, waitDays: 0 }, ...steps]) {
      db.seed(step, { id: `st${s.order}`, sequenceId: "s1", kind: "CALL", callMaxDurationSec: 60, ...s });
    }
    const at = new Date(Date.now() - 1000 - daysAgo * DAY);
    db.seed(recipient, { id: "r1", sequenceId: "s1", organizationId: "a", email: "p@example.test", phone: "(202) 555-0123", status: "ACTIVE", currentStep: 1, [due]: at, vars: {} });
    return at;
  }
  const person = () => db.row(recipient, "r1")!;

  afterEach(() => {
    if (person()) expect(statuses(statusEnum)).toContain(person().status);
  });
  beforeEach(() => {
    db.reset();
    ran.mockClear();
  });

  it("goes on to the next step, no sooner than planned", async () => {
    const at = seed([{ order: 3, waitDays: 9 }, { order: 2, waitDays: 4 }]);
    await tick();
    expect(person()).toMatchObject({ status: "ACTIVE", currentStep: 2 });
    expect(person()[due].getTime()).toBe(at.getTime() + 4 * DAY);
    await tick();
    expect(ran).not.toHaveBeenCalled();
  });

  it("whose time has passed too: it runs in the next round, once", async () => {
    seed([{ order: 2, waitDays: 4 }], 10);
    await tick();
    expect(ran).not.toHaveBeenCalled();
    await tick();
    expect(ran).toHaveBeenCalledTimes(1);
  });

  const attempt = (stepKey: string, state: string, claimedAt = new Date()) =>
    db.seed("contactAttempt", { id: "at1", organizationId: "a", stepKey, state, claimedAt });

  it.each(keys)("an unclear contact at the deleted step: held (%#)", async (key) => {
    seed([{ order: 2, waitDays: 0 }]);
    attempt(key, "UNKNOWN");
    await tick();
    await tick();
    expect(person()).toMatchObject({ status: held, currentStep: 1, [due]: null });
    expect(ran).not.toHaveBeenCalled();
  });

  it.each(keys)("one under way: looked at again in 5 minutes (%#)", async (key) => {
    seed([{ order: 2, waitDays: 0 }]);
    attempt(key, "CLAIMED");
    await tick();
    expect(person()).toMatchObject({ status: "ACTIVE", currentStep: 1 });
    expect(Math.round((person()[due].getTime() - Date.now()) / 60_000)).toBe(5);
  });

  it("one that went out: the wait counts from then", async () => {
    seed([{ order: 2, waitDays: 4 }], 10);
    const claimedAt = new Date(Date.now() - DAY);
    attempt(keys[0], "ACCEPTED", claimedAt);
    await tick();
    expect(person().currentStep).toBe(2);
    expect(person()[due].getTime()).toBe(claimedAt.getTime() + 4 * DAY);
  });

  it("one that certainly didn't: as without", async () => {
    seed([{ order: 2, waitDays: 4 }]);
    attempt(keys[0], "RELEASED");
    await tick();
    expect(person().currentStep).toBe(2);
  });

  it("no step is left: completed, and an earlier one isn't repeated", async () => {
    seed([]);
    await tick();
    expect(person()).toMatchObject({ status: "COMPLETED", [due]: null });
    expect(ran).not.toHaveBeenCalled();
  });
});
