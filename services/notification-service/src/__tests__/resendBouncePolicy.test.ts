/**
 * CAL-033 — what the Resend webhook does per bounce class (D-005), and how its
 * suppression writes fail. Numbers in titles are the spec's acceptance criteria.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import { fakeDb, type Model, type Row } from "./helpers/fakePrisma.js";
import { deliver, svixHeaders, toSecret, EMAIL_KEY } from "./helpers/svix.js";
import { getServiceSecret } from "../config.js";
import { emitTenantEvent } from "../lib/webhookEmit.js";
import { isSuppressed } from "../lib/email.js";
import resendWebhookRouter from "../routes/resendWebhook.js";

vi.mock("@callora/shared", async () => ({ ...(await vi.importActual<object>("@callora/shared")), prisma: (await import("./helpers/fakePrisma.js")).fakeDb.client }));
vi.mock("../config.js", () => ({ getServiceSecret: vi.fn() }));
vi.mock("../lib/webhookEmit.js", () => ({ emitTenantEvent: vi.fn(async () => undefined) }));

const PATH = "/api/email/webhook/resend";
const ADDRESS = "gone@example.test";
const app = express();
app.use("/api/email", resendWebhookRouter);

const NO_BOUNCE = Symbol("no bounce key");
/** `bounce` is the whole `data.bounce` value. */
function payload(type: string, bounce: unknown = NO_BOUNCE): string {
  return JSON.stringify({
    type,
    data: {
      email_id: "email-abc",
      to: ["Gone@Example.test"],
      subject: "Secret subject",
      ...(bounce === NO_BOUNCE ? {} : { bounce }),
    },
  });
}
const bounced = (type: string) => payload("email.bounced", { type });
const permanent = () => bounced("Permanent");
const send = (body: string, id = "msg_1") => deliver(app, PATH, body, svixHeaders(body, { key: EMAIL_KEY, id }));

const log = (overrides: Row = {}): Row => ({
  id: "log-1",
  organizationId: "org-1",
  recipient: ADDRESS,
  providerMessageId: "email-abc",
  status: "SENT",
  createdAt: 100,
  ...overrides,
});
const stamps = { deliveredAt: null, openedAt: null, clickedAt: null, bouncedAt: null, complainedAt: null };
function seedCold(): void {
  fakeDb.seed("coldSend", {
    id: "cs-1", organizationId: "org-1", email: ADDRESS, providerMessageId: "email-abc",
    sequenceId: "seq-1", recipientId: "rcpt-1", senderId: "snd-1", status: "SENT", ...stamps,
  });
  fakeDb.seed("coldSequence", { id: "seq-1", organizationId: "org-1", totalBounced: 0 });
  fakeDb.seed("coldRecipient", { id: "rcpt-1", organizationId: "org-1", status: "ACTIVE", nextSendAt: "later" });
  fakeDb.seed("coldEmailSender", { id: "snd-1", domainId: "dom-1" });
  fakeDb.seed("coldEmailDomain", { id: "dom-1", reputationScore: 100, status: "ACTIVE", cooldownUntil: null });
}
function seedCampaign(): void {
  fakeDb.seed("emailSend", {
    id: "es-1", campaignId: "camp-1", organizationId: "org-1", email: ADDRESS,
    providerMessageId: "email-abc", status: "SENT", ...stamps,
  });
  fakeDb.seed("emailCampaign", { id: "camp-1", organizationId: "org-1", totalBounced: 0 });
}

const TABLES: Model[] = [
  "emailLog", "emailSuppression", "emailSend", "emailCampaign", "coldSend", "coldSequence",
  "coldRecipient", "coldReply", "coldEmailSender", "coldEmailDomain", "outreachRecipient", "outreachSequence",
];
const snapshot = () => Object.fromEntries(TABLES.map((t) => [t, fakeDb.rows(t)]));
const first = (model: Model) => fakeDb.rows(model)[0];
const event = (id = "msg_1") => fakeDb.rows("resendWebhookEvent").find((r) => r.id === `email:${id}`);
const suppressions = () =>
  fakeDb.rows("emailSuppression").map(({ email, organizationId, reason, source }) => ({ email, organizationId, reason, source }));
const row = (organizationId: string | null, reason: string, source = "RESEND_WEBHOOK") => ({
  email: ADDRESS,
  organizationId,
  reason,
  source,
});
const coded = (code: string) => Object.assign(new Error(`failed for ${ADDRESS} (${code})`), { code });

let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  fakeDb.reset();
  vi.mocked(getServiceSecret).mockResolvedValue(toSecret(EMAIL_KEY));
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  error = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  // AC 11
  const s = fakeDb.client.emailSuppression;
  const scopes = [
    ...s.findFirst.mock.calls.map(([a]) => a.where).filter((w) => w && !("OR" in w)),
    ...s.updateMany.mock.calls.map(([a]) => a.where),
    ...s.create.mock.calls.map(([a]) => a.data),
  ];
  for (const scope of scopes) expect(scope?.organizationId).not.toBeUndefined();
  expect(s.upsert).not.toHaveBeenCalled();
  warn.mockRestore();
  error.mockRestore();
});

describe("AC1: a permanent bounce, in any casing", () => {
  const casings = ["Permanent", "permanent", "PERMANENT"];

  it.each(casings)("%s: suppresses for the org and marks the EmailLog", async (type) => {
    fakeDb.seed("emailLog", log());
    expect((await send(bounced(type))).status).toBe(200);
    expect(suppressions()).toEqual([row("org-1", "BOUNCED")]);
    expect(first("emailLog").status).toBe("BOUNCED");
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(casings)("%s: applies every cold-send outcome", async (type) => {
    seedCold();
    expect((await send(bounced(type))).body).toEqual({ received: true, kind: "cold" });
    expect(suppressions()).toEqual([row("org-1", "BOUNCED")]);
    expect(first("coldSend")).toMatchObject({ status: "BOUNCED", bouncedAt: expect.any(Date) });
    expect(first("coldSequence").totalBounced).toBe(1);
    expect(first("coldRecipient")).toMatchObject({ status: "BOUNCED", nextSendAt: null });
    expect(first("coldEmailDomain").reputationScore).toBe(98);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(casings)("%s: applies the legacy campaign outcomes", async (type) => {
    seedCampaign();
    expect((await send(bounced(type))).status).toBe(200);
    expect(suppressions()).toEqual([row("org-1", "BOUNCED")]);
    expect(first("emailSend")).toMatchObject({ status: "BOUNCED", bouncedAt: expect.any(Date) });
    expect(first("emailCampaign").totalBounced).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });
});

// Everything an event could touch, per way of owning the message.
const seeds: Array<[string, () => void]> = [
  ["EmailLog + ColdSend", () => (fakeDb.seed("emailLog", log()), seedCold())],
  ["EmailLog + EmailSend", () => (fakeDb.seed("emailLog", log()), seedCampaign())],
  ["conflicting owners", () => (fakeDb.seed("emailLog", log({ organizationId: "org-other" })), seedCold(), seedCampaign())],
  ["unmatched", () => undefined],
];

/** 200, processed, and no other write in any table. */
async function expectNoEffect(body: string): Promise<void> {
  fakeDb.seed("emailSuppression", row("org-1", "MANUAL", "USER"));
  const before = snapshot();

  const res = await send(body);

  expect(res.status).toBe(200);
  expect(res.body).toEqual({ received: true });
  expect(fakeDb.writes()).toEqual(["resendWebhookEvent.update", "resendWebhookEvent.upsert"]);
  expect(snapshot()).toEqual(before);
  expect(fakeDb.client.$transaction).not.toHaveBeenCalled();
  expect(emitTenantEvent).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
  expect(event()?.processedAt).toBeInstanceOf(Date);
}

describe.each(seeds)("AC2: a temporary bounce or a delay (%s)", (_label, seed) => {
  it.each([
    ...["Transient", "Temporary", "Undetermined", "transient", "TEMPORARY", "uNdEtErMiNeD"].map(
      (type) => [type, bounced(type)] as const,
    ),
    ["delivery_delayed", payload("email.delivery_delayed")] as const,
    ["delivery_delayed naming a permanent bounce", payload("email.delivery_delayed", { type: "Permanent" })] as const,
  ])("%s writes nothing but the processed marker and warns nobody", async (_name, body) => {
    seed();
    await expectNoEffect(body);
    expect(warn).not.toHaveBeenCalled();
  });
});

const unrecognised: Array<[string, unknown, "missing" | "unknown", string?]> = [
  ["no bounce", NO_BOUNCE, "missing"],
  ["bounce a string", "Permanent", "missing"],
  ["no type", { subType: "General" }, "missing"],
  ["type null", { type: null }, "missing"],
  ["type empty", { type: "" }, "unknown"],
  ["type a number", { type: 1 }, "unknown"],
  ["type an object", { type: { name: "Permanent" } }, "unknown"],
  ["type Weird", { type: "Weird" }, "unknown", "Weird"],
  ["type 33 letters", { type: "q".repeat(33) }, "unknown"],
  ["type containing an address", { type: `550 ${ADDRESS} unknown` }, "unknown"],
];

describe.each(seeds)("AC3: an unrecognised bounce type (%s)", (_label, seed) => {
  it.each(unrecognised)("%s: no effect and exactly one safe warning", async (_name, bounce, problem, value) => {
    seed();
    await expectNoEffect(payload("email.bounced", bounce));

    expect(warn.mock.calls).toStrictEqual([
      [expect.any(String), { eventId: "email:msg_1", problem, ...(value ? { value } : {}) }],
    ]);
    const logged = JSON.stringify(warn.mock.calls);
    for (const leak of ["@", "email-abc", "Secret subject", "q".repeat(33)]) expect(logged).not.toContain(leak);
  });
});

describe("AC3: redelivery", () => {
  it("does not warn again for the same svix-id", async () => {
    await send(bounced("Weird"));
    expect((await send(bounced("Weird"))).body).toMatchObject({ idempotent: true });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("returns 500 and can be retried when marking the event processed fails", async () => {
    seedCold();
    fakeDb.failOnce("resendWebhookEvent", "update");
    expect((await send(bounced("Transient"))).status).toBe(500);
    expect((await send(bounced("Transient"))).status).toBe(200);
    expect(event()?.processedAt).toBeInstanceOf(Date);
    expect(first("coldSend").bouncedAt).toBeNull();
  });
});

describe("AC4: a temporary event and a permanent bounce for one message, in either order", () => {
  const temporaries: Array<[string, () => string]> = [
    ["a Transient bounce", () => bounced("Transient")],
    ["a delay", () => payload("email.delivery_delayed")],
    ["an unrecognised bounce", () => bounced("Weird")],
  ];
  const orders = temporaries.flatMap(([label, temporary]) => [
    [`${label}, then permanent`, [temporary, permanent]] as const,
    [`permanent, then ${label}`, [permanent, temporary]] as const,
  ]);

  it.each(orders)("cold send: %s counts once with one penalty", async (_label, bodies) => {
    seedCold();
    for (const [i, body] of bodies.entries()) expect((await send(body(), `msg_${i}`)).status).toBe(200);

    expect(first("coldSend")).toMatchObject({ status: "BOUNCED", bouncedAt: expect.any(Date) });
    expect(first("coldSequence").totalBounced).toBe(1);
    expect(first("coldRecipient")).toMatchObject({ status: "BOUNCED", nextSendAt: null });
    expect(first("coldEmailDomain").reputationScore).toBe(98);
    expect(suppressions()).toEqual([row("org-1", "BOUNCED")]);
  });

  it.each(orders)("campaign send: %s counts once", async (_label, bodies) => {
    seedCampaign();
    for (const [i, body] of bodies.entries()) expect((await send(body(), `msg_${i}`)).status).toBe(200);

    expect(first("emailSend")).toMatchObject({ status: "BOUNCED", bouncedAt: expect.any(Date) });
    expect(first("emailCampaign").totalBounced).toBe(1);
    expect(suppressions()).toEqual([row("org-1", "BOUNCED")]);
  });
});

describe("AC5: unsubscribe events", () => {
  it.each(["email.unsubscribed", "contact.unsubscribed"])("%s never touches emailSuppression", async (type) => {
    fakeDb.seed("emailLog", log());
    seedCold();
    expect((await send(payload(type))).status).toBe(200);
    for (const method of Object.values(fakeDb.client.emailSuppression)) expect(method).not.toHaveBeenCalled();
  });
});

describe("AC6/7: a stronger stored reason survives a permanent bounce", () => {
  it.each([
    ["UNSUBSCRIBED", "ONE_CLICK", "org-1"],
    ["COMPLAINED", "RESEND_WEBHOOK", "org-1"],
  ])("org row %s / %s is unchanged", async (reason, source, org) => {
    fakeDb.seed("emailLog", log());
    fakeDb.seed("emailSuppression", row(org, reason, source));
    expect((await send(permanent())).status).toBe(200);
    expect(suppressions()).toEqual([row(org, reason, source)]);
    expect(event()?.processedAt).toBeInstanceOf(Date);
  });

  it("a global complaint is unchanged by a later unmatched bounce", async () => {
    await send(payload("email.complained"), "msg_c");
    await send(permanent(), "msg_b");
    expect(suppressions()).toEqual([row(null, "COMPLAINED")]);
  });
});

/** Postgres refuses every insert for an organisation that was deleted. */
function deleteOrganisation(org: string): void {
  const create = fakeDb.client.emailSuppression.create.getMockImplementation()!;
  fakeDb.client.emailSuppression.create.mockImplementation((args) =>
    args.data?.organizationId === org ? (Promise.reject(coded("P2003")) as never) : create(args),
  );
}

describe("AC9: a bounce for a deleted organisation", () => {
  beforeEach(() => {
    fakeDb.seed("emailLog", log());
    deleteOrganisation("org-1");
  });

  it("writes one global row, warns once without the address and completes", async () => {
    const res = await send(permanent());

    expect(res.status).toBe(200);
    expect(suppressions()).toEqual([row(null, "BOUNCED")]);
    expect(warn.mock.calls).toStrictEqual([
      [expect.any(String), { organizationId: "org-1", reason: "BOUNCED", source: "RESEND_WEBHOOK" }],
    ]);
    expect(error).not.toHaveBeenCalled();
    expect(event()?.processedAt).toBeInstanceOf(Date);
    expect(first("emailLog").status).toBe("BOUNCED");
    expect((await isSuppressed(ADDRESS, "org-2")).suppressed).toBe(true);
  });

  it("adds no second row on a redelivery, with the same or a new svix-id", async () => {
    await send(permanent(), "msg_a");
    await send(permanent(), "msg_a");
    expect((await send(permanent(), "msg_b")).status).toBe(200);
    expect(suppressions()).toEqual([row(null, "BOUNCED")]);
  });

  it.each(["COMPLAINED", "UNSUBSCRIBED"])("leaves an existing global %s row unchanged", async (reason) => {
    fakeDb.seed("emailSuppression", row(null, reason, "EARLIER"));
    expect((await send(permanent())).status).toBe(200);
    expect(suppressions()).toEqual([row(null, reason, "EARLIER")]);
  });

  it("still applies the cold-send outcomes", async () => {
    seedCold();
    expect((await send(permanent())).status).toBe(200);
    expect(first("coldSequence").totalBounced).toBe(1);
    expect(first("coldRecipient").status).toBe("BOUNCED");
  });
});

describe("AC10: any other failure is still a 500", () => {
  const noGlobalRow = () => expect(suppressions().filter((r) => r.organizationId === null)).toEqual([]);
  async function expectFailed(body = permanent()): Promise<void> {
    const res = await send(body);
    expect(res.status).toBe(500);
    expect(res.text).not.toContain(ADDRESS);
    expect(event()?.processedAt).toBeUndefined();
  }

  it.each<[string, "findFirst" | "create" | "updateMany", Error]>([
    ["create without a code", "create", new Error("database unavailable")],
    ["create with P2024", "create", coded("P2024")],
    ["findFirst without a code", "findFirst", new Error("database unavailable")],
    ["findFirst with P2024", "findFirst", coded("P2024")],
    ["updateMany without a code", "updateMany", new Error("database unavailable")],
    ["updateMany with P2024", "updateMany", coded("P2024")],
  ])("suppression %s: 500, no global row, and the retry completes", async (_label, method, failure) => {
    fakeDb.seed("emailLog", log());
    if (method === "updateMany") fakeDb.seed("emailSuppression", row("org-1", "MANUAL", "USER"));
    fakeDb.failOnce("emailSuppression", method, failure);

    await expectFailed();
    noGlobalRow();

    expect((await send(permanent())).status).toBe(200);
    expect(suppressions()).toEqual([row("org-1", "BOUNCED")]);
  });

  it.each<[string, () => void, Model, "update" | "updateMany"]>([
    ["emailLog.updateMany", () => fakeDb.seed("emailLog", log()), "emailLog", "updateMany"],
    ["coldSequence.update", seedCold, "coldSequence", "update"],
    ["emailSend.updateMany", seedCampaign, "emailSend", "updateMany"],
  ])("P2003 from %s is not mistaken for a dead org", async (_label, seed, model, method) => {
    seed();
    fakeDb.failOnce(model, method, coded("P2003"));

    await expectFailed();

    expect(suppressions()).toEqual([row("org-1", "BOUNCED")]);
    noGlobalRow();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["a complaint's global create", () => payload("email.complained")],
    ["an unmatched bounce's global create", permanent],
  ])("P2003 on %s is not retried", async (_label, body) => {
    fakeDb.failOnce("emailSuppression", "create", coded("P2003"));

    await expectFailed(body());

    expect(fakeDb.client.emailSuppression.create).toHaveBeenCalledTimes(1);
    expect(suppressions()).toEqual([]);
  });
});

describe("AC11: tenant isolation", () => {
  it("a bounce for org-b leaves org-a's row and the global row alone", async () => {
    // MANUAL everywhere: a write that lost its scope would turn them all BOUNCED.
    const orgA = row("org-a", "MANUAL", "USER");
    const global = row(null, "MANUAL", "ADMIN");
    fakeDb.seed("emailSuppression", orgA, row("org-b", "MANUAL", "USER"), global);
    fakeDb.seed("emailLog", log({ organizationId: "org-b" }));

    expect((await send(permanent())).status).toBe(200);

    expect(suppressions()).toEqual([orgA, row("org-b", "BOUNCED"), global]);
  });
});
