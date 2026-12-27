/**
 * CAL-201 — automations are safe to switch on: size limits, switching off,
 * deleted automations and contacts, one plain address, the 12th try and the
 * routes' error answers. Real worker, routes, claims and quota on a fake
 * database. Locks and SQL (the trigger's lock, the timer's turns, partwayCount,
 * the third sweep statement) are checked against Postgres in
 * tests/integration/repeat-emails.check.mjs.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { prisma } from "@callora/shared";
import { emailAutomationTick } from "../workers/emailAutomationWorker.js";
import { emailSweep } from "../workers/emailSweep.js";
import marketingRouter, { enqueueAutomationRun } from "../routes/emailMarketing.js";
import { validateAutomationSequence } from "../routes/emailMarketing/automationSchema.js";
import { plainAddress, publicContext } from "../lib/automationContext.js";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  process.env.SMTP_HOST = "smtp.test";
  return {
    smtp: vi.fn(async (_mail: unknown) => ({ messageId: "smtp-1" })),
    verify: vi.fn(async () => true),
    reportError: vi.fn(),
    automationsOn: true,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const fake = (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb();
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: (await vi.importActual<any>("./helpers/jsonPath")).withJsonPath(fake),
    isOrgBlocked: quota.isOrgBlocked,
    QuotaExceededError: quota.QuotaExceededError,
    reportError: h.reportError,
    logger: h.log,
    stopping: new AbortController().signal,
    giveUp: new AbortController().signal,
  };
});
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: h.smtp, verify: h.verify }) } }));
vi.mock("../lib/coldEmailBilling.js", () => ({
  assertColdEmailSpendCap: async () => ({ ok: true, reservedAt: new Date() }),
  releaseColdEmailSpend: async () => undefined,
}));
vi.mock("../lib/marketingSwitches.js", () => ({
  EMAIL_CAMPAIGNS_ENABLED: true,
  get EMAIL_AUTOMATIONS_ENABLED() {
    return h.automationsOn;
  },
}));
vi.mock("../lib/queue.js", () => ({
  emailAutomationQueue: { add: vi.fn() },
  emailCampaignQueue: { add: vi.fn(), getJobs: async () => [] },
}));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: `user-${req.headers["x-org"]}`, organizationId: req.headers["x-org"], role: "ADMIN" };
    next();
  },
}));

type Row = Record<string, any>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  snapshot(): Record<string, Row[]>;
  failOnce(model: string, op: string, error?: Error): void;
  onRaw(fn: (sql: string, values: unknown[]) => unknown): void;
};

const TO = "jane@prospect.test";
const MINUTE = 60_000;
const SEND = { kind: "SEND_EMAIL", templateId: "tpl" };
const TWO = [SEND, SEND];

function seedOrg(org: string) {
  db.seed("plan", { id: `plan-${org}`, maxEmailsPerMonth: null });
  db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null });
  db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
}
function addAutomation(id: string, org = "a", more: Row = {}) {
  db.seed("emailAutomation", {
    id, organizationId: org, name: "follow up", trigger: "DEAL_WON", sequence: TWO, active: true, deletedAt: null, ...more,
  });
}
function addRun(id: string, { automationId = "au", org = "a", status = "RUNNING", context = {}, more = {} as Row } = {}) {
  db.seed("emailAutomationRun", {
    id, automationId, organizationId: org, contactId: null, status, currentStep: 0,
    context: { email: TO, _next: { at: Date.now() - 1, tries: 0 }, ...context },
    ...more,
  });
}
function seed(sequence: Row[] = TWO, { context = {}, contactId = null as string | null } = {}) {
  seedOrg("a");
  addAutomation("au", "a", { sequence });
  addRun("run", { context: contactId ? { contactId, ...context } : context, more: { contactId } });
  db.seed("emailTemplate", { id: "tpl", organizationId: "a", deletedAt: null, subject: "Hello", htmlBody: "<p>Hello</p>" });
}
const addContact = (id: string, org = "a", businessName = "Acme & Co") =>
  db.seed("contact", { id, organizationId: org, businessName, phone: "+12025550100" });

const tick = (runId = "run") => emailAutomationTick({ data: { runId } } as never);
const run = (id = "run") => db.row("emailAutomationRun", id)!;
const state = (id = "run") => [run(id).status, run(id).currentStep];
const statuses = () => Object.fromEntries(db.rows("emailAutomationRun").map((r) => [r.id, r.status]));
const setRun = (data: Row, id = "run") => prisma.emailAutomationRun.updateMany({ where: { id }, data });
const due = (id = "run") => {
  const context = run(id).context as Row;
  return setRun({ context: { ...context, _next: { ...context._next, at: Date.now() - 1 } } }, id);
};
/** As Postgres does when the row goes: `contactId` is set to null on its runs. */
const removeContact = async (id: string) => {
  await prisma.contact.deleteMany({ where: { id } });
  await prisma.emailAutomationRun.updateMany({ where: { contactId: id }, data: { contactId: null } });
};
const attempts = () => db.rows("contactAttempt").map((a) => [a.stepKey, a.state]);
const units = () => db.rows("usageRecord").reduce((n, r) => n + r.emailsSent, 0);
const logs = () => db.rows("emailLog").map((r) => r.status);
const mails = () => h.smtp.mock.calls.map((c) => c[0] as { to: any; subject: string; html: string });
const nothingKept = () => expect([mails().length, units(), attempts().length, logs().length]).toEqual([0, 0, 0, 0]);
const claim = (state: string, stepKey = "automation:run:0") =>
  db.seed("contactAttempt", { id: "att", organizationId: "a", channel: "EMAIL", stepKey, state, units: 1, claimedAt: new Date() });
const meanwhile = (change: () => unknown) =>
  h.verify.mockImplementation(async () => {
    await change();
    return true;
  });

/** The trigger's `FOR SHARE` query, answered from the fake rows. */
function answerTheLock() {
  db.onRaw((sql, [id, org]) =>
    sql.includes("FOR SHARE")
      ? db.rows("emailAutomation").filter((a) => a.id === id && a.organizationId === org && a.active && !a.deletedAt)
      : [],
  );
}

let server: Server;
let base = "";
const printed: unknown[] = [];
const everythingLogged = () =>
  JSON.stringify([printed, h.log.info.mock.calls, h.log.warn.mock.calls, h.log.error.mock.calls]);

beforeAll(async () => {
  const app = express().use(express.json({ limit: "5mb" })).use(marketingRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const m of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void printed.push(...args));
  }
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
});
beforeEach(() => {
  db.reset();
  printed.length = 0;
  h.automationsOn = true;
  h.smtp.mockReset().mockResolvedValue({ messageId: "smtp-1" });
  h.verify.mockReset().mockResolvedValue(true);
  h.reportError.mockClear();
  Object.values(h.log).forEach((f) => f.mockClear());
});

async function api(org: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "x-org": org, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Row };
}

/** Both ways a customer switches an automation. */
const SWITCHES: Array<[string, (org: string, id: string, active: boolean) => ReturnType<typeof api>]> = [
  ["PATCH /:id/activate", (org, id, active) => api(org, "PATCH", `/automations/${id}/activate`, { active })],
  ["PATCH /:id", (org, id, active) => api(org, "PATCH", `/automations/${id}`, { active })],
];
const auditDiffs = () => db.rows("auditLog").map((r) => [r.action, r.organizationId, r.entityId, r.metadata?.diff]);

// =====================================================================
// Switching off (criterion 2, D-020)
// =====================================================================

/** One run in each state, a second automation, and another organisation's. */
function everyKindOfRun() {
  seed();
  for (const status of ["PAUSED", "COMPLETED", "FAILED", "UNKNOWN", "CANCELED"]) addRun(status.toLowerCase(), { status });
  addAutomation("other");
  addRun("other-running", { automationId: "other" });
  addRun("other-paused", { automationId: "other", status: "PAUSED" });
  seedOrg("b");
  addAutomation("au-b", "b");
  addRun("b-running", { automationId: "au-b", org: "b" });
}
const UNTOUCHED = {
  completed: "COMPLETED", failed: "FAILED", unknown: "UNKNOWN", canceled: "CANCELED",
  "other-running": "RUNNING", "other-paused": "PAUSED", "b-running": "RUNNING",
};

describe.each(SWITCHES)("switching off with %s", (_name, turn) => {
  const action = _name.endsWith("activate") ? "EMAIL_AUTOMATION_TOGGLE" : "EMAIL_AUTOMATION_UPDATE";

  it("stops its running and paused runs, and no other; the audit row has the number", async () => {
    everyKindOfRun();
    expect(await turn("a", "au", false)).toEqual({ status: 200, body: { ok: true } });

    expect(db.row("emailAutomation", "au")!.active).toBe(false);
    expect(statuses()).toEqual({ run: "CANCELED", paused: "CANCELED", ...UNTOUCHED });
    expect(auditDiffs()).toEqual([[action, "a", "au", { active: false, stoppedRuns: 2 }]]);

    // A second "off" finds none.
    await turn("a", "au", false);
    expect(auditDiffs()[1][3]).toEqual({ active: false, stoppedRuns: 0 });
  });

  it("on again, at once: the stopped runs stay stopped and send nothing; a new trigger works", async () => {
    seed();
    await turn("a", "au", false);
    expect((await turn("a", "au", true)).status).toBe(200);
    expect(auditDiffs()[1][3]).toEqual({ active: true });

    await tick();
    expect(state()).toEqual(["CANCELED", 0]);
    nothingKept();

    answerTheLock();
    await enqueueAutomationRun("a", "DEAL_WON", { email: TO });
    const [, created] = db.rows("emailAutomationRun");
    expect(created.status).toBe("RUNNING");
    await tick(created.id);
    expect(mails()).toHaveLength(1);
  });

  it("another organisation: 404, nothing changed, nothing audited", async () => {
    everyKindOfRun();
    const before = db.snapshot();
    expect(await turn("b", "au", false)).toEqual({ status: 404, body: { error: "not_found" } });
    expect(db.snapshot()).toEqual(before);
  });

  it("a deleted automation: 404, nothing changed", async () => {
    seed();
    await prisma.emailAutomation.updateMany({ where: { id: "au" }, data: { deletedAt: new Date() } });
    const before = db.snapshot();
    expect((await turn("a", "au", false)).status).toBe(404);
    expect(db.snapshot()).toEqual(before);
  });

  it("a database error: internal_error without its text, and nothing changed", async () => {
    seed();
    const before = db.snapshot();
    db.failOnce("emailAutomationRun", "updateMany", new Error(`secret-detail ${TO}`));
    const res = await turn("a", "au", false);
    expect(res).toEqual({ status: 500, body: { error: "internal_error" } });
    // The automation's own change was taken back with it.
    expect(db.snapshot()).toEqual(before);
    expect(everythingLogged()).not.toContain("secret-detail");
  });

  it("between the worker's check and the claim: no claim, unit or email", async () => {
    seed();
    meanwhile(() => turn("a", "au", false));
    await tick();
    expect(state()).toEqual(["CANCELED", 0]);
    nothingKept();
  });

  it("while the mail server has the message: it is logged as sent and nothing follows", async () => {
    seed();
    h.smtp.mockImplementation(async () => {
      await turn("a", "au", false);
      return { messageId: "m" };
    });
    await tick();
    expect(state()).toEqual(["CANCELED", 0]);
    expect(logs()).toEqual(["SENT"]);
    await turn("a", "au", true);
    await tick();
    expect(mails()).toHaveLength(1);
  });
});

describe("new steps and switching off in one request", () => {
  const steps = () => (db.row("emailAutomation", "au")!.sequence as Row[]).length;

  it("is taken: nobody is partway through any more", async () => {
    everyKindOfRun();
    const res = await api("a", "PATCH", "/automations/au", { active: false, sequence: [SEND] });
    expect(res.status).toBe(200);
    expect(steps()).toBe(1);
    expect(statuses()).toEqual({ run: "CANCELED", paused: "CANCELED", ...UNTOUCHED });
    expect(auditDiffs()[0][3]).toEqual({ active: false, sequence: "changed", stoppedRuns: 2 });
  });

  it("new steps without switching off are refused and change nothing, not even the name", async () => {
    seed();
    const before = db.snapshot();
    const res = await api("a", "PATCH", "/automations/au", { name: "renamed", active: true, sequence: [SEND] });
    expect(res).toMatchObject({ status: 409, body: { error: "automation_in_use" } });
    expect(db.snapshot()).toEqual(before);
  });

  it("another organisation can't, with its own template either", async () => {
    everyKindOfRun();
    db.seed("emailTemplate", { id: "tpl-b", organizationId: "b", deletedAt: null, subject: "B", htmlBody: "B" });
    const before = db.snapshot();
    const res = await api("b", "PATCH", "/automations/au", {
      active: false, sequence: [{ kind: "SEND_EMAIL", templateId: "tpl-b" }],
    });
    expect(res.status).toBe(404);
    expect(db.snapshot()).toEqual(before);
  });
});

describe("the worker and the claim look again (criteria 2, 4)", () => {
  it.each([
    ["switched off", { active: false }],
    ["deleted", { deletedAt: new Date() }],
  ])("an automation that is %s ends the run as CANCELED", async (_name, data) => {
    seed();
    await prisma.emailAutomation.updateMany({ where: { id: "au" }, data });
    await tick();
    expect(state()).toEqual(["CANCELED", 0]);
    nothingKept();
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.reportError).not.toHaveBeenCalled();
  });

  it.each([
    ["switched off", { active: false }],
    ["deleted", { deletedAt: new Date() }],
  ])("%s between the check and the claim, the run still RUNNING: the claim refuses", async (_name, data) => {
    seed();
    meanwhile(() => prisma.emailAutomation.updateMany({ where: { id: "au" }, data }));
    await tick();
    nothingKept();
    await due();
    await tick();
    expect(state()).toEqual(["CANCELED", 0]);
    nothingKept();
  });

  it("a run with a contact is sent", async () => {
    addContact("c");
    seed(TWO, { contactId: "c" });
    await tick();
    expect(state()).toEqual(["RUNNING", 1]);
    expect(attempts()).toEqual([["automation:run:0", "ACCEPTED"]]);
  });

  it("contact removed before a step: CANCELED, no email", async () => {
    addContact("c");
    seed(TWO, { contactId: "c" });
    await removeContact("c");
    expect(run().contactId).toBeNull();
    await tick();
    expect(state()).toEqual(["CANCELED", 0]);
    nothingKept();
  });

  it("contact removed during a wait: the email after it isn't sent", async () => {
    addContact("c");
    seed([SEND, { kind: "WAIT", days: 3 }, SEND], { contactId: "c" });
    await tick();
    await tick();
    expect(state()).toEqual(["RUNNING", 2]);
    await removeContact("c");
    await due();
    await tick();
    expect(state()).toEqual(["CANCELED", 2]);
    expect(mails()).toHaveLength(1);
  });

  it("contact removed between the check and the claim: no claim, unit or email, then CANCELED", async () => {
    addContact("c");
    seed(TWO, { contactId: "c" });
    meanwhile(() => removeContact("c"));
    await tick();
    nothingKept();
    expect(state()).toEqual(["RUNNING", 0]);
    await due();
    await tick();
    expect(state()).toEqual(["CANCELED", 0]);
    nothingKept();
  });

  it("a deleted template: that email is skipped and the next one goes out", async () => {
    seed([{ kind: "SEND_EMAIL", templateId: "gone" }, SEND]);
    db.seed("emailTemplate", { id: "gone", organizationId: "a", deletedAt: new Date(), subject: "Old", htmlBody: "Old" });
    await tick();
    expect(state()).toEqual(["RUNNING", 1]);
    nothingKept();
    await tick();
    expect(state()).toEqual(["COMPLETED", 2]);
    expect(mails().map((m) => m.subject)).toEqual(["Hello"]);
  });
});

// =====================================================================
// The trigger (criteria 2, 5)
// =====================================================================

describe("a trigger", () => {
  beforeEach(() => {
    seedOrg("a");
    addAutomation("au");
    answerTheLock();
  });
  const created = () => db.rows("emailAutomationRun");

  it.each([
    ["no address at all", undefined],
    ["null", null],
    ["empty", ""],
    ["only spaces", "   "],
    ["a name", "Jane <jane@prospect.test>"],
    ["a quoted name", '"Jane" jane@prospect.test'],
    ["two addresses", "jane@prospect.test, john@prospect.test"],
    ["two with a semicolon", "jane@prospect.test;john@prospect.test"],
    ["a line break", "jane@prospect.test\r\nBcc: john@prospect.test"],
    ["a list", ["jane@prospect.test"]],
    ["a number", 7],
    ["too long", `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.${"e".repeat(63)}.test`],
  ])("with %s creates no run, and logs no address", async (_name, email) => {
    await enqueueAutomationRun("a", "DEAL_WON", { email: email as never, data: { email: TO } });
    expect(created()).toEqual([]);
    expect(everythingLogged()).not.toMatch(/prospect/);
  });

  it("keeps the address trimmed, and its data can't replace address or contact", async () => {
    await enqueueAutomationRun("a", "DEAL_WON", {
      email: `  ${TO} `,
      contactId: "c-real",
      data: { email: "other@evil.test", contactId: "c-other" },
    });
    expect(created()).toEqual([
      expect.objectContaining({ contactId: "c-real", context: expect.objectContaining({ email: TO, contactId: "c-real" }) }),
    ]);
  });

  it("without a contact, its data can't add one", async () => {
    await enqueueAutomationRun("a", "DEAL_WON", { email: TO, data: { contactId: "c-other" } });
    expect(created()[0].contactId).toBeNull();
    expect(created()[0].context.contactId).toBeNull();
  });

  it("keeps text up to 500 characters, numbers and yes/no, and nothing nested", async () => {
    await enqueueAutomationRun("a", "DEAL_WON", {
      email: TO,
      data: { long: "x".repeat(501), n: 3, yes: false, nested: { a: "b" }, list: [1], nothing: null, _next: 1 },
    });
    const { _next, ...context } = created()[0].context;
    expect(context).toEqual({ long: "x".repeat(500), n: 3, yes: false, email: TO, contactId: null });
  });

  it("switched off or deleted after the list was read: no run", async () => {
    // The lock's query finds nothing, as Postgres does after a switch-off it waited for.
    db.onRaw(() => []);
    await enqueueAutomationRun("a", "DEAL_WON", { email: TO });
    expect(created()).toEqual([]);
  });

  it("starts nothing of another organisation", async () => {
    seedOrg("b");
    await enqueueAutomationRun("b", "DEAL_WON", { email: TO });
    expect(created()).toEqual([]);
  });
});

// =====================================================================
// One plain address (criterion 5)
// =====================================================================

describe("the address of a stored run", () => {
  it("is sent trimmed, to nodemailer as an object", async () => {
    seed([SEND], { context: { email: `  ${TO}\t` } });
    await tick();
    expect(mails()[0].to).toEqual({ name: "", address: TO });
    expect(db.rows("emailLog")[0].recipient).toBe(TO);
    expect(db.rows("contactAttempt")[0].destination).toBe(TO);
  });

  it.each([
    ["a name", `Jane <${TO}>`],
    ["two addresses", `${TO}, john@prospect.test`],
    ["empty", ""],
    ["not text", { address: TO }],
    ["a list", [TO]],
  ])("%s: skipped and logged without it, and the run goes on", async (_name, email) => {
    seed(TWO, { context: { email } });
    await tick();
    expect(state()).toEqual(["RUNNING", 1]);
    nothingKept();
    expect(h.log.warn).toHaveBeenCalledTimes(1);
    expect(everythingLogged()).not.toMatch(/prospect/);
  });

  it.each([[TO], [` ${TO} `], [TO.toUpperCase()], [`\n${TO.toUpperCase()}\t`]])(
    "an opted-out address stays blocked as %j",
    async (email) => {
      seed([SEND], { context: { email } });
      db.seed("emailSuppression", { id: "s", email: TO, organizationId: "a", reason: "UNSUBSCRIBED" });
      await tick();
      expect(logs()).toEqual(["SUPPRESSED"]);
      expect(mails()).toEqual([]);
    },
  );

  it("plainAddress takes one address and nothing else", () => {
    expect(plainAddress(` ${TO} `)).toBe(TO);
    for (const bad of [`${TO},x@y.test`, `<${TO}>`, `a b@prospect.test`, "jane", null, undefined, 1, {}]) {
      expect(plainAddress(bad)).toBeNull();
    }
  });
});

// =====================================================================
// Size (criterion 1)
// =====================================================================

describe("size limits of what is saved", () => {
  const template = { name: "n", subject: "s", htmlBody: "h" };

  it.each([
    ["htmlBody", 500_000],
    ["textBody", 500_000],
    ["subject", 998],
  ])("template %s: %i characters are saved, one more isn't, on POST and PATCH", async (field, max) => {
    seedOrg("a");
    const at = { ...template, [field]: "x".repeat(max) };
    const over = { ...template, [field]: "x".repeat(max + 1) };
    const saved = await api("a", "POST", "/templates", at);
    expect(saved.status).toBe(201);
    expect((await api("a", "PATCH", `/templates/${saved.body.id}`, at)).status).toBe(200);
    expect((await api("a", "POST", "/templates", over)).status).toBe(400);
    expect((await api("a", "PATCH", `/templates/${saved.body.id}`, over)).status).toBe(400);
    expect(db.rows("emailTemplate")).toHaveLength(1);
  });

  const override = (n: number) => [{ ...SEND, subjectOverride: "s".repeat(n) }];
  /** A sequence whose JSON has exactly `size` characters. */
  const sized = (size: number) => {
    const steps = (value: string) => [
      { kind: "WAIT", days: 1, unknown: value },
      SEND,
    ];
    return steps("v".repeat(size - JSON.stringify(steps("")).length));
  };

  it.each([
    ["a subjectOverride of 998", override(998), override(999)],
    ["a sequence of 100,000 characters", sized(100_000), sized(100_001)],
  ])("%s is taken, one more isn't, on POST and PATCH", async (_name, at, over) => {
    seedOrg("a");
    db.seed("emailTemplate", { id: "tpl", organizationId: "a", deletedAt: null, subject: "Hello", htmlBody: "Hello" });
    expect(validateAutomationSequence(at)).toBeNull();
    expect(validateAutomationSequence(over)).not.toBeNull();
    const body = { name: "n", trigger: "DEAL_WON", sequence: at };
    const saved = await api("a", "POST", "/automations", body);
    expect(saved.status).toBe(201);
    expect((await api("a", "POST", "/automations", { ...body, sequence: over })).status).toBe(400);
    expect((await api("a", "PATCH", `/automations/${saved.body.id}`, { sequence: over })).status).toBe(400);
    expect(db.rows("emailAutomation")).toHaveLength(1);
  });

  it("a trigger's data is cut again when a stored run is read", () => {
    expect(publicContext({ a: "x".repeat(10_000), deep: { a: { b: 1 } } })).toEqual({ a: "x".repeat(500) });
  });
});

// Prisma refuses to store half an emoji (shown on Postgres in repeat-emails.check.mjs).
describe("text the database refuses", () => {
  const HALF = `${"x".repeat(499)}\u{1F600}`;

  it("a trigger's data: no half emoji, at the cut or anywhere else, and no null character", () => {
    expect(publicContext({ a: HALF, b: "a\uD83Db\uDE00c\u0000d", c: "ok \u{1F600}" })).toEqual({
      a: "x".repeat(499),
      b: "abcd",
      c: "ok \u{1F600}",
    });
  });

  it("a contact's long name and an old overlong subject: the email and its log hold none", async () => {
    seed([SEND], { contactId: "c1" });
    addContact("c1", "a", HALF);
    await prisma.emailTemplate.updateMany({
      where: { id: "tpl" },
      data: { subject: `${"y".repeat(997)}\u{1F600}`, htmlBody: "<p>{{company}}</p>" },
    });
    await tick();
    expect(h.smtp).toHaveBeenCalledOnce();
    const mail = h.smtp.mock.calls[0][0] as { subject: string; html: string };
    expect(mail).toMatchObject({ subject: "y".repeat(997), html: expect.stringMatching(/^<p>x{499}<\/p>\n/) });
    expect(JSON.stringify(db.rows("emailLog"))).not.toMatch(/\\ud83d/i);
    expect(db.rows("emailLog")).toHaveLength(1);
  });

  it("one run that can't be made is reported and costs the other automations nothing", async () => {
    seedOrg("a");
    addAutomation("one");
    addAutomation("two");
    answerTheLock();
    db.failOnce("emailAutomationRun", "create");
    await enqueueAutomationRun("a", "DEAL_WON", { email: TO });
    expect(db.rows("emailAutomationRun")).toHaveLength(1);
    expect(h.reportError).toHaveBeenCalledOnce();
  });
});

const template = (data: Row) => prisma.emailTemplate.updateMany({ where: { id: "tpl" }, data });
/** 2,001 tags with 500 characters each: just over a million. */
const TOO_LARGE = "{{v}}".repeat(2_001);
const LONG = { v: "x".repeat(10_000) };

describe("an email too large when it is built", () => {
  it("FAILED on the first try: nothing claimed, logged once, no error report", async () => {
    seed(TWO, { context: LONG });
    await template({ htmlBody: TOO_LARGE });
    await tick();
    expect(state()).toEqual(["FAILED", 0]);
    nothingKept();
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.reportError).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledTimes(1);
    expect(everythingLogged()).not.toMatch(/prospect/);
  });

  it("an email of exactly a million characters is sent", async () => {
    seed([SEND], { context: LONG });
    await template({ htmlBody: "{{v}}".repeat(2_000) });
    await tick();
    expect(state()).toEqual(["COMPLETED", 1]);
    expect(mails()[0].html.split("\n<!-- -->")[0]).toHaveLength(1_000_000);
  });

  it.each([
    ["UNKNOWN", ["UNKNOWN", 0]],
    ["CLAIMED", ["RUNNING", 0]],
    ["ACCEPTED", ["COMPLETED", 1]],
    ["RELEASED", ["FAILED", 0]],
  ])("after an earlier try left the claim %s: the run is %j", async (claimed, expected) => {
    seed([SEND], { context: LONG });
    await template({ htmlBody: TOO_LARGE });
    claim(claimed);
    await tick();
    expect(state()).toEqual(expected);
    expect(mails()).toEqual([]);
  });

  it("nested and very long trigger data can't make it too large", async () => {
    seed([SEND], { context: { v: "x".repeat(2_000_000), deep: { a: "y".repeat(2_000_000) } } });
    await template({ htmlBody: "[{{v}}{{deep}}{{deep.a}}]" });
    await tick();
    expect(mails()[0].html).toMatch(/^\[x{500}\]\n/);
  });

  it("an old draft's overlong subject is cut to 998 characters, and `&` stays `&`", async () => {
    addContact("c");
    seed([{ ...SEND, subjectOverride: `{{company}} ${"s".repeat(5_000)}` }], { contactId: "c" });
    await tick();
    // Cut before the tag is filled in.
    expect(mails()[0].subject).toBe(`Acme & Co ${"s".repeat(998 - "{{company}} ".length)}`);
  });
});

// =====================================================================
// The 12th try (criterion 8, D-012)
// =====================================================================

describe("an email that may have gone out is never only FAILED", () => {
  /** The result can't be saved: the claim stays CLAIMED. */
  const failSaving = () => {
    for (let i = 0; i < 3; i++) db.failOnce("contactAttempt", "updateMany");
  };

  it("sent on the 12th try and saving fails: stays RUNNING, then UNKNOWN, one email", async () => {
    seed(TWO, { context: { _next: { at: 0, tries: 11 } } });
    failSaving();
    await tick();
    expect(attempts()).toEqual([["automation:run:0", "CLAIMED"]]);
    expect(state()).toEqual(["RUNNING", 0]);
    expect(run().context._next.tries).toBe(12);
    expect(run().context._next.at).toBeGreaterThan(Date.now() + 59 * MINUTE);

    // Its next look, with the claim not yet expired: still not failed.
    await due();
    await tick();
    expect(state()).toEqual(["RUNNING", 0]);

    await prisma.contactAttempt.updateMany({ where: {}, data: { claimedAt: new Date(0) } });
    await emailSweep();
    await due();
    await tick();
    expect(state()).toEqual(["UNKNOWN", 0]);
    expect(mails()).toHaveLength(1);
    expect(logs()).toEqual(["UNKNOWN"]);
    expect(h.reportError.mock.calls.filter((c) => String(c[2]).includes("run failed"))).toEqual([]);
  });

  it("a 12th try that sent nothing still ends FAILED", async () => {
    seed(TWO, { context: { _next: { at: 0, tries: 11 } } });
    h.verify.mockRejectedValue(new Error("down"));
    await tick();
    expect(state()).toEqual(["FAILED", 0]);
    expect(h.reportError).toHaveBeenCalledTimes(1);
  });
});

// =====================================================================
// The routes (criteria 3, 7, 9)
// =====================================================================

describe("GET /automations", () => {
  it.each([true, false])("says whether automations can send (%s)", async (on) => {
    h.automationsOn = on;
    addAutomation("au");
    db.onRaw(() => []);
    const res = await api("a", "GET", "/automations");
    expect(res.body.available).toBe(on);
    expect(res.body.items[0].partwayCount).toBe(0);
  });

  it("gives each automation its own count, asked for the caller's organisation", async () => {
    addAutomation("au");
    addAutomation("quiet");
    const asked = vi.fn((sql: string, _values: unknown[]) =>
      sql.includes("DISTINCT") ? [{ automationId: "au", total: 12 }, { automationId: "au-b", total: 9 }] : [],
    );
    db.onRaw(asked);
    const res = await api("a", "GET", "/automations");
    expect(Object.fromEntries(res.body.items.map((i: Row) => [i.id, i.partwayCount]))).toEqual({ au: 12, quiet: 0 });
    expect(asked.mock.calls.map((c) => c[1][0])).toEqual(["a", "a"]);
  });
});

describe("a database error on create and update", () => {
  const boom = () => new Error(`secret-detail ${TO}`);

  it.each([
    ["POST", "/automations", "create", { name: "n", trigger: "DEAL_WON", sequence: [{ kind: "WAIT", days: 1 }] }],
    ["PATCH", "/automations/au", "updateMany", { name: "n" }],
    ["PATCH", "/automations/au/activate", "updateMany", { active: true }],
  ])("%s %s answers internal_error without the error's text", async (method, path, op, body) => {
    seed();
    db.failOnce("emailAutomation", op, boom());
    expect(await api("a", method, path, body)).toEqual({ status: 500, body: { error: "internal_error" } });
    expect(everythingLogged()).not.toContain("secret-detail");
  });
});

// CAL-214: emails may be large, so no list and no audit row holds them.
describe("large texts", () => {
  const TEXT = "the whole email";
  const texts = { htmlBody: TEXT, textBody: TEXT };
  const base = { organizationId: "a", deletedAt: null, name: "n", subject: "s", createdAt: new Date() };

  it("the lists leave them out, and one template is read with them", async () => {
    seedOrg("a");
    seedOrg("b");
    db.seed("emailTemplate", { id: "t1", ...base, ...texts });
    db.seed("emailCampaign", { id: "c1", ...base, ...texts, status: "DRAFT" });
    for (const [path, id] of [["/templates", "t1"], ["/campaigns", "c1"]]) {
      const res = await api("a", "GET", path);
      expect(res.body.items).toMatchObject([{ id, name: "n", subject: "s" }]);
      expect(JSON.stringify(res.body)).not.toContain(TEXT);
    }
    expect(await api("a", "GET", "/templates/t1")).toMatchObject({ status: 200, body: { id: "t1", ...texts } });
    expect(await api("b", "GET", "/templates/t1")).toEqual({ status: 404, body: { error: "not_found" } });
    await prisma.emailTemplate.updateMany({ where: { id: "t1" }, data: { deletedAt: new Date() } });
    expect((await api("a", "GET", "/templates/t1")).status).toBe(404);
  });

  it.each([
    ["/templates/t1", "emailTemplate", { name: "new", htmlBody: "changed", textBody: "changed" }],
    ["/campaigns/c1", "emailCampaign", { changed: ["name", "htmlBody", "textBody"] }],
  ])(
    "PATCH %s saves them, and the audit row says only that they changed",
    async (path, model, diff) => {
      seedOrg("a");
      db.seed("emailTemplate", { id: "t1", ...base, htmlBody: "old", textBody: null });
      db.seed("emailCampaign", { id: "c1", ...base, htmlBody: "old", textBody: null, status: "DRAFT" });
      expect((await api("a", "PATCH", path, { name: "new", ...texts })).status).toBe(200);
      expect(db.rows(model)[0]).toMatchObject({ name: "new", ...texts });
      expect(auditDiffs()[0][3]).toEqual(diff);
    },
  );

  it("one request adds at most 10,000 people to a list", async () => {
    seedOrg("a");
    db.seed("emailRecipientList", { id: "l1", ...base });
    const before = db.snapshot();
    const emails = Array.from({ length: 10_001 }, (_, i) => `p${i}@prospect.test`);
    expect((await api("a", "POST", "/lists/l1/contacts", { emails })).status).toBe(400);
    expect((await api("a", "POST", "/lists/l1/contacts", { contactIds: emails })).status).toBe(400);
    expect(db.snapshot()).toEqual(before);
  });
});
