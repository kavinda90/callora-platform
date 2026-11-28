/**
 * CAL-006 / CAL-027 — Resend delivery-event webhook (/api/email/webhook/resend):
 * Svix signature, svix-id idempotency, suppression and tenant scoping.
 *
 * Payloads follow the real Resend shape: no top-level `id`, `data.to` is an array,
 * and `data.email_id` is shared by every event about the same email.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import express from "express";
import { fakeDb } from "./helpers/fakePrisma.js";
import { deliver, nowSeconds, svixHeaders, toSecret, EMAIL_KEY, INBOUND_KEY } from "./helpers/svix.js";
import { getServiceSecret } from "../config.js";
import { emitTenantEvent } from "../lib/webhookEmit.js";
import { upsertSuppression } from "../lib/suppression.js";
import resendWebhookRouter from "../routes/resendWebhook.js";

vi.mock("@callora/shared", async () => ({ prisma: (await import("./helpers/fakePrisma.js")).fakeDb.client }));
// Only the async getter exists: the db and aws secret backends can't serve sync reads.
vi.mock("../config.js", () => ({ getServiceSecret: vi.fn() }));
vi.mock("../lib/webhookEmit.js", () => ({ emitTenantEvent: vi.fn(async () => undefined) }));

const PATH = "/api/email/webhook/resend";
const SECRETS: Record<string, string> = {
  RESEND_WEBHOOK_SECRET: toSecret(EMAIL_KEY),
  RESEND_INBOUND_SECRET: toSecret(INBOUND_KEY),
};

// Same mount as app.ts mountResendWebhooks(): raw-body router under /api/email.
const app = express();
app.use("/api/email", resendWebhookRouter);

function payload(type: string, data: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type,
    created_at: "2026-11-28T10:00:00.000Z",
    data: { email_id: "email-abc", to: ["Gone@Example.test"], from: "Acme <hi@acme.test>", subject: "Hi", ...data },
    ...extra,
  });
}

const bounce = () => payload("email.bounced");

/** A genuine delivery: signed with this route's secret. */
const send = (body: string, id = "msg_evt_1") => deliver(app, PATH, body, svixHeaders(body, { key: EMAIL_KEY, id }));

const orgLog = (overrides: Record<string, unknown> = {}) => ({
  id: "log-1",
  organizationId: "org-1",
  recipient: "gone@example.test",
  providerMessageId: "email-abc",
  status: "SENT",
  createdAt: 100,
  ...overrides,
});

const suppressions = () =>
  fakeDb.rows("emailSuppression").map(({ email, organizationId, reason, source }) => ({ email, organizationId, reason, source }));

let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  fakeDb.reset();
  vi.mocked(getServiceSecret).mockImplementation(async (name) => SECRETS[name]);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  errorLog.mockRestore();
});

describe("signature verification", () => {
  beforeEach(() => fakeDb.seed("emailLog", orgLog()));

  it("accepts a genuine Svix delivery and suppresses a bounced recipient (lower-cased) for that org", async () => {
    const res = await send(bounce());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
    expect(suppressions()).toEqual([
      { email: "gone@example.test", organizationId: "org-1", reason: "BOUNCED", source: "RESEND_WEBHOOK" },
    ]);
    expect(fakeDb.rows("emailLog")[0].status).toBe("BOUNCED");
    expect(fakeDb.rows("resendWebhookEvent")[0]).toMatchObject({
      id: "email:msg_evt_1",
      type: "email.bounced",
      processedAt: expect.any(Date),
    });
  });

  it("reads RESEND_WEBHOOK_SECRET through the async secret getter", async () => {
    await send(bounce());
    expect(getServiceSecret).toHaveBeenCalledWith("RESEND_WEBHOOK_SECRET");
  });

  const rejected: Array<[string, (body: string) => Record<string, string>]> = [
    ["no signature headers", () => ({})],
    ["a different key", (body) => svixHeaders(body, { key: Buffer.from("attacker-key-0123456789") })],
    ["the inbound route's secret", (body) => svixHeaders(body, { key: INBOUND_KEY })],
    ["a timestamp 10 minutes old", (body) => svixHeaders(body, { key: EMAIL_KEY, timestamp: nowSeconds() - 600 })],
    ["a timestamp 10 minutes ahead", (body) => svixHeaders(body, { key: EMAIL_KEY, timestamp: nowSeconds() + 600 })],
    ["a signature over a different body", () => svixHeaders(payload("email.delivered"), { key: EMAIL_KEY })],
    ["a missing svix-id", (body) => {
      const { "svix-id": _omit, ...rest } = svixHeaders(body, { key: EMAIL_KEY });
      return rest;
    }],
    ["a swapped svix-id", (body) => ({ ...svixHeaders(body, { key: EMAIL_KEY }), "svix-id": "msg_other" })],
    ["a legacy resend-signature hex only", (body) => ({
      "resend-signature": crypto.createHmac("sha256", SECRETS.RESEND_WEBHOOK_SECRET).update(body).digest("hex"),
    })],
    ["a legacy x-resend-signature hex only", (body) => ({
      "x-resend-signature": `sha256=${crypto.createHmac("sha256", SECRETS.RESEND_WEBHOOK_SECRET).update(body).digest("hex")}`,
    })],
    ["a legacy hex value in svix-signature", (body) => ({
      "svix-signature": crypto.createHmac("sha256", SECRETS.RESEND_WEBHOOK_SECRET).update(body).digest("hex"),
    })],
  ];

  it.each(rejected)("returns 400 and writes nothing for %s", async (_label, headers) => {
    const body = bounce();
    const res = await deliver(app, PATH, body, headers(body));

    expect(res.status).toBe(400);
    expect(fakeDb.writes()).toEqual([]);
    expect(emitTenantEvent).not.toHaveBeenCalled();
  });

  it("returns 400 and writes nothing for a signed body that isn't a JSON object", async () => {
    for (const body of ["not json", "[1]", "null"]) {
      const res = await send(body);
      expect(res.status).toBe(400);
    }
    expect(fakeDb.writes()).toEqual([]);
  });
});

describe("secret configuration fails closed", () => {
  beforeEach(() => fakeDb.seed("emailLog", orgLog()));

  it("returns 500 and processes nothing when the secret can't be read", async () => {
    vi.mocked(getServiceSecret).mockRejectedValue(new Error("secret not found"));
    const res = await send(bounce());

    expect(res.status).toBe(500);
    expect(fakeDb.writes()).toEqual([]);
  });

  it.each([
    ["empty", ""],
    ["unprefixed", "plainsecret"],
    ["not base64", "whsec_!!!!not-base64"],
    ["shorter than 16 bytes", toSecret(Buffer.from("tiny-key"))],
  ])("returns 500, processes nothing and leaks nothing when the secret is %s", async (_label, secret) => {
    vi.mocked(getServiceSecret).mockResolvedValue(secret);
    const body = bounce();
    // Even a delivery signed with the raw secret string must not get through.
    const res = await deliver(app, PATH, body, svixHeaders(body, { key: Buffer.from(secret) }));

    expect(res.status).toBe(500);
    expect(fakeDb.writes()).toEqual([]);
    if (secret) {
      expect(res.text).not.toContain(secret);
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain(secret);
    }
  });
});

describe("idempotency on svix-id", () => {
  beforeEach(() => fakeDb.seed("emailLog", orgLog()));

  it("looks the event up under the prefixed svix-id", async () => {
    await send(bounce(), "msg_lookup");
    expect(fakeDb.client.resendWebhookEvent.findUnique).toHaveBeenCalledWith({ where: { id: "email:msg_lookup" } });
  });

  it("acknowledges an already-processed event and does nothing else", async () => {
    fakeDb.seed("resendWebhookEvent", { id: "email:msg_evt_1", type: "email.bounced", processedAt: new Date() });
    const res = await send(bounce());

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ idempotent: true });
    expect(fakeDb.writes()).toEqual([]);
  });

  it("processes a retried delivery only once", async () => {
    await send(bounce());
    const retry = await send(bounce());

    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ idempotent: true });
    expect(fakeDb.client.emailSuppression.upsert).toHaveBeenCalledTimes(1);
  });

  it("is not blocked by the same svix-id processed on the inbound route", async () => {
    fakeDb.seed("resendWebhookEvent", { id: "inbound:msg_evt_1", type: "email.bounced", processedAt: new Date() });
    await send(bounce());
    expect(suppressions()).toHaveLength(1);
  });

  it("still processes a bounce that follows 'delivered' for the same email_id", async () => {
    await send(payload("email.delivered"), "msg_delivered");
    expect(suppressions()).toEqual([]);
    expect(fakeDb.rows("emailLog")[0].status).toBe("DELIVERED");

    const res = await send(bounce(), "msg_bounced");

    expect(res.body).toEqual({ received: true });
    expect(suppressions()).toEqual([expect.objectContaining({ organizationId: "org-1", reason: "BOUNCED" })]);
    expect(fakeDb.rows("emailLog")[0].status).toBe("BOUNCED");
  });

  it("leaves a failed event unprocessed, returns a generic 500, and completes it on retry", async () => {
    fakeDb.failOnce("emailSuppression", "upsert", "connection to db-host-7 refused");
    const first = await send(bounce());

    expect(first.status).toBe(500);
    expect(first.text).not.toContain("db-host-7");
    expect(fakeDb.rows("resendWebhookEvent")[0].processedAt).toBeUndefined();

    const retry = await send(bounce());

    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ received: true });
    expect(suppressions()).toHaveLength(1);
    expect(fakeDb.rows("resendWebhookEvent")[0].processedAt).toBeInstanceOf(Date);
  });

  it("returns 500 (so Svix retries) when the idempotency lookup itself fails", async () => {
    fakeDb.failOnce("resendWebhookEvent", "findUnique");
    const res = await send(bounce());
    expect(res.status).toBe(500);
    expect(suppressions()).toEqual([]);
  });
});

describe("suppression", () => {
  const globalRow = (reason: string) => ({
    email: "gone@example.test",
    organizationId: null,
    reason,
    source: "RESEND_WEBHOOK",
  });

  const expectNoNullCompoundUpsert = () => {
    for (const [args] of fakeDb.client.emailSuppression.upsert.mock.calls) {
      const compound = args.where?.email_organizationId as { organizationId?: unknown } | undefined;
      expect(compound?.organizationId).not.toBeNull();
    }
  };

  it("writes a global row for a complaint with no EmailLog", async () => {
    const res = await send(payload("email.complained"));

    expect(res.status).toBe(200);
    expect(fakeDb.client.emailSuppression.findFirst).toHaveBeenCalledWith({
      where: { email: "gone@example.test", organizationId: null },
    });
    expect(fakeDb.client.emailSuppression.create).toHaveBeenCalledWith({
      data: expect.objectContaining(globalRow("COMPLAINED")),
    });
    expect(suppressions()).toEqual([globalRow("COMPLAINED")]);
    expectNoNullCompoundUpsert();
  });

  it("writes a global row for a bounce with no EmailLog", async () => {
    const res = await send(bounce());

    expect(res.status).toBe(200);
    expect(suppressions()).toEqual([globalRow("BOUNCED")]);
    expectNoNullCompoundUpsert();
  });

  it("writes a global row for every complaint, even when the email belongs to an org", async () => {
    fakeDb.seed("emailLog", orgLog());
    const res = await send(payload("email.complained"));

    expect(res.status).toBe(200);
    expect(suppressions()).toEqual([globalRow("COMPLAINED")]);
    expect(fakeDb.rows("emailLog")[0].status).toBe("COMPLAINED");
    expectNoNullCompoundUpsert();
  });

  it("updates the existing global row by id instead of adding another", async () => {
    fakeDb.seed("emailSuppression", { id: "sup-global", ...globalRow("BOUNCED"), source: "OLD" });
    const res = await send(payload("email.complained"));

    expect(res.status).toBe(200);
    expect(fakeDb.client.emailSuppression.update).toHaveBeenCalledWith({
      where: { id: "sup-global" },
      data: { reason: "COMPLAINED", source: "RESEND_WEBHOOK" },
    });
    expect(fakeDb.client.emailSuppression.create).not.toHaveBeenCalled();
    expect(suppressions()).toEqual([globalRow("COMPLAINED")]);
  });

  it("never overwrites an org's row when writing the global row", async () => {
    const orgRow = {
      email: "gone@example.test",
      organizationId: "org-2",
      reason: "UNSUBSCRIBED",
      source: "USER",
    };
    fakeDb.seed("emailSuppression", { id: "sup-org-2", ...orgRow });

    await send(payload("email.complained"));

    expect(suppressions()).toEqual([orgRow, globalRow("COMPLAINED")]);
  });

  it("keeps suppressing on email.delivery_delayed (policy change is follow-up F4)", async () => {
    fakeDb.seed("emailLog", orgLog());
    await send(payload("email.delivery_delayed"));
    expect(suppressions()).toEqual([expect.objectContaining({ organizationId: "org-1", reason: "BOUNCED" })]);
  });

  it.each(["email.sent", "email.delivered", "email.opened", "email.clicked"])(
    "does not suppress on %s",
    async (type) => {
      fakeDb.seed("emailLog", orgLog());
      const res = await send(payload(type));
      expect(res.status).toBe(200);
      expect(suppressions()).toEqual([]);
    },
  );

  it("accepts data.to as a plain string", async () => {
    await send(payload("email.bounced", { to: "Solo@Example.test" }));
    expect(suppressions()).toEqual([expect.objectContaining({ email: "solo@example.test" })]);
  });

  it("prefers the recipient on the EmailLog matched by email_id over data.to", async () => {
    fakeDb.seed("emailLog", orgLog({ recipient: "Real@Example.test" }));
    await send(payload("email.bounced", { to: ["alias@example.test"] }));
    expect(suppressions()).toEqual([expect.objectContaining({ email: "real@example.test", organizationId: "org-1" })]);
  });

  it("lower-cases data.to before looking up an EmailLog by address", async () => {
    fakeDb.seed("emailLog", orgLog({ providerMessageId: null }));
    await send(bounce());
    expect(suppressions()).toEqual([expect.objectContaining({ email: "gone@example.test", organizationId: "org-1" })]);
  });

  it.each([
    ["org-scoped", "org-1"],
    ["global", null],
  ])("upsertSuppression() lower-cases the address for an %s row", async (_label, organizationId) => {
    const args = { organizationId, reason: "BOUNCED", source: "RESEND_WEBHOOK" };
    await upsertSuppression({ ...args, email: "Mixed@Case.Test" });
    await upsertSuppression({ ...args, email: "MIXED@case.test" });

    expect(suppressions()).toEqual([{ ...args, email: "mixed@case.test" }]);
  });

  it("writes no suppression when there is no recipient at all", async () => {
    const res = await send(payload("email.bounced", { to: [] }));
    expect(res.status).toBe(200);
    expect(suppressions()).toEqual([]);
  });
});

describe("tenant isolation", () => {
  const otherOrgRow = {
    id: "sup-org-2",
    email: "gone@example.test",
    organizationId: "org-2",
    reason: "UNSUBSCRIBED",
    source: "USER",
  };

  it("scopes a bounce to the EmailLog's org and ignores any org named in the payload", async () => {
    fakeDb.seed("emailLog", orgLog(), orgLog({ id: "log-2", organizationId: "org-2", providerMessageId: "email-other", createdAt: 200 }));
    fakeDb.seed("emailSuppression", otherOrgRow);
    const body = payload(
      "email.bounced",
      { organizationId: "org-2", orgId: "org-2", tags: { organizationId: "org-2" } },
      { organizationId: "org-2" },
    );

    const res = await send(body);

    expect(res.status).toBe(200);
    expect(fakeDb.client.emailSuppression.upsert).toHaveBeenCalledTimes(1);
    expect(fakeDb.client.emailSuppression.upsert.mock.calls[0][0].where).toEqual({
      email_organizationId: { email: "gone@example.test", organizationId: "org-1" },
    });
    expect(fakeDb.rows("emailSuppression")).toEqual([
      otherOrgRow,
      expect.objectContaining({ organizationId: "org-1", reason: "BOUNCED" }),
    ]);
    expect(fakeDb.rows("emailLog").map((l) => l.status)).toEqual(["BOUNCED", "SENT"]);
  });

  it("emits open events only to the org that sent the email", async () => {
    fakeDb.seed("emailLog", orgLog());
    await send(payload("email.opened", { organizationId: "org-2" }));

    expect(emitTenantEvent).toHaveBeenCalledTimes(1);
    expect(emitTenantEvent).toHaveBeenCalledWith("org-1", "EMAIL_OPENED", {
      recipient: "gone@example.test",
      providerMessageId: "email-abc",
    });
  });

  // Cold-send workers write no EmailLog, so the org is guessed from the newest
  // EmailLog for the same address, which can belong to another tenant (follow-up F9).
  // Here org-b sent the cold email; org-a merely emailed the same person before.
  describe("cold send from org-b to an address that org-a has also emailed", () => {
    beforeEach(() => {
      fakeDb.seed("emailLog", orgLog({ id: "log-a", organizationId: "org-a", providerMessageId: "email-from-a" }));
      fakeDb.seed("coldSend", {
        id: "cs-b",
        organizationId: "org-b",
        providerMessageId: "email-abc",
        sequenceId: "seq-b",
        recipientId: "rcpt-b",
        senderId: null,
      });
      fakeDb.seed("coldSequence", { id: "seq-b", organizationId: "org-b", totalBounced: 0, totalOpened: 0 });
      fakeDb.seed("coldRecipient", { id: "rcpt-b", organizationId: "org-b", status: "ACTIVE" });
    });

    // BUG (F9): remove `.fails` once the org comes from the ColdSend row.
    it.fails("does not modify org-a's EmailLog", async () => {
      await send(bounce());
      expect(fakeDb.rows("emailLog")[0].status).toBe("SENT");
    });

    // BUG (F9): the sending org gets no suppression of its own.
    it.fails("suppresses the address for org-b, not org-a", async () => {
      await send(bounce());
      expect(suppressions().map((s) => s.organizationId)).toEqual(["org-b"]);
    });

    it("does not send org-b's open event to org-a", async () => {
      await send(payload("email.opened"));
      expect(emitTenantEvent).not.toHaveBeenCalledWith("org-a", expect.anything(), expect.anything());
    });
  });
});

describe("cold-send events", () => {
  const complaint = () => payload("email.complained");
  const evt = (type: string) => payload(type);
  const sendRow = () => fakeDb.rows("coldSend").find((r) => r.id === "cs-1")!;
  const seq = (id = "seq-1") => fakeDb.rows("coldSequence").find((r) => r.id === id)!;
  const rcpt = (id = "rcpt-1") => fakeDb.rows("coldRecipient").find((r) => r.id === id)!;
  const dom = (id = "dom-1") => fakeDb.rows("coldEmailDomain").find((r) => r.id === id)!;
  const processed = (id = "msg_evt_1") => fakeDb.rows("resendWebhookEvent").find((r) => r.id === `email:${id}`)?.processedAt;
  const NEXT = new Date("2026-12-01T00:00:00Z");

  function seedAll(score = 100): void {
    fakeDb.seed("coldSend", {
      id: "cs-1",
      providerMessageId: "email-abc",
      sequenceId: "seq-1",
      recipientId: "rcpt-1",
      senderId: "snd-1",
      status: "SENT",
      deliveredAt: null,
      openedAt: null,
      clickedAt: null,
      bouncedAt: null,
      complainedAt: null,
    });
    fakeDb.seed("coldSequence", {
      id: "seq-1",
      totalBounced: 0,
      totalComplained: 0,
      totalDelivered: 0,
      totalOpened: 0,
      totalClicked: 0,
      totalUnsubscribed: 0,
    });
    fakeDb.seed("coldRecipient", { id: "rcpt-1", status: "ACTIVE", nextSendAt: NEXT });
    fakeDb.seed("coldEmailSender", { id: "snd-1", domainId: "dom-1" });
    fakeDb.seed("coldEmailDomain", { id: "dom-1", reputationScore: score, status: "ACTIVE", cooldownUntil: null });
  }
  beforeEach(() => seedAll());

  function expectCleanBounce(): void {
    expect(sendRow().bouncedAt).toBeInstanceOf(Date);
    expect(sendRow().status).toBe("BOUNCED");
    expect(seq().totalBounced).toBe(1);
    expect(rcpt()).toMatchObject({ status: "BOUNCED", nextSendAt: null });
    expect(dom()).toMatchObject({ reputationScore: 98, status: "ACTIVE" });
    expect(processed()).toBeInstanceOf(Date);
  }
  function expectNothingPersisted(): void {
    expect(sendRow().bouncedAt).toBeNull();
    expect(sendRow().status).toBe("SENT");
    expect(seq().totalBounced).toBe(0);
    expect(rcpt()).toMatchObject({ status: "ACTIVE", nextSendAt: NEXT });
    expect(dom()).toMatchObject({ reputationScore: 100, status: "ACTIVE", cooldownUntil: null });
    expect(processed()).toBeUndefined();
  }

  it("AC1: a bounce applies all four outcomes", async () => {
    const res = await send(bounce());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kind: "cold" });
    expectCleanBounce();
  });

  it("AC2: a complaint applies all four outcomes", async () => {
    const res = await send(complaint());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kind: "cold" });
    expect(sendRow().complainedAt).toBeInstanceOf(Date);
    expect(sendRow().status).toBe("COMPLAINED");
    expect(seq().totalComplained).toBe(1);
    expect(rcpt()).toMatchObject({ status: "UNSUBSCRIBED", nextSendAt: null });
    expect(dom().reputationScore).toBe(90);
    expect(processed()).toBeInstanceOf(Date);
  });

  it("a bounce stops the recipient and counts once, even if Svix retries", async () => {
    const first = await send(bounce());
    await send(bounce());

    expect(first.body).toMatchObject({ kind: "cold" });
    expect(rcpt()).toMatchObject({ status: "BOUNCED", nextSendAt: null });
    expect(seq().totalBounced).toBe(1);
    expect(processed()).toBeInstanceOf(Date);
  });

  describe("cooldown boundary", () => {
    it("score 52 + bounce -> 50: still ACTIVE, no cooldownUntil", async () => {
      fakeDb.reset();
      seedAll(52);
      await send(bounce());
      expect(dom()).toMatchObject({ reputationScore: 50, status: "ACTIVE", cooldownUntil: null });
      expect(fakeDb.tx.coldEmailDomain.update).toHaveBeenCalledTimes(1);
    });

    it("score 51 + bounce -> 49: COOLDOWN until now + 24h", async () => {
      fakeDb.reset();
      seedAll(51);
      await send(bounce());
      const d = dom();
      expect(d).toMatchObject({ reputationScore: 49, status: "COOLDOWN" });
      expect(Math.abs((d.cooldownUntil as Date).getTime() - (Date.now() + 24 * 3600_000))).toBeLessThan(60_000);
    });

    it("score 5 + complaint -> clamped to 0, COOLDOWN", async () => {
      fakeDb.reset();
      seedAll(5);
      await send(complaint());
      expect(dom()).toMatchObject({ reputationScore: 0, status: "COOLDOWN" });
      expect(dom().cooldownUntil).toBeInstanceOf(Date);
    });
  });

  describe("failed then retried (AC 3 + 4)", () => {
    const cases: Array<[string, Parameters<typeof fakeDb.failOnce>, string?]> = [
      ["coldSend.updateMany", ["coldSend", "updateMany"]],
      ["coldRecipient.update", ["coldRecipient", "update"]],
      ["coldSequence.update", ["coldSequence", "update"]],
      ["coldEmailSender.findUnique", ["coldEmailSender", "findUnique"]],
      ["coldEmailDomain.update", ["coldEmailDomain", "update"]],
    ];

    it.each(cases)("%s fails: 500, nothing persists, retry gives the clean end state", async (_name, [model, method]) => {
      fakeDb.failOnce(model, method);
      const first = await send(bounce());
      expect(first.status).toBe(500);
      expectNothingPersisted();

      const retry = await send(bounce());
      expect(retry.status).toBe(200);
      expect(retry.body).toMatchObject({ kind: "cold" });
      expectCleanBounce();
    });

    it("the cooldown (second domain) update failing rolls back the first penalty too", async () => {
      fakeDb.reset();
      seedAll(51);
      // let the decrement through, fail the follow-up cooldown write
      const real = fakeDb.tx.coldEmailDomain.update.getMockImplementation()!;
      fakeDb.tx.coldEmailDomain.update
        .mockImplementationOnce(real)
        .mockImplementationOnce(() => {
          throw new Error("database unavailable");
        });
      expect((await send(bounce())).status).toBe(500);
      expect(dom()).toMatchObject({ reputationScore: 51, status: "ACTIVE", cooldownUntil: null });
      expect(seq().totalBounced).toBe(0);
      expect(rcpt().status).toBe("ACTIVE");

      expect((await send(bounce())).status).toBe(200);
      expect(dom()).toMatchObject({ reputationScore: 49, status: "COOLDOWN" });
      expect(seq().totalBounced).toBe(1);
      expect(rcpt().status).toBe("BOUNCED");
    });

    it("complaint: a failure on the domain write leaves nothing and the retry applies once", async () => {
      fakeDb.failOnce("coldEmailDomain", "update");
      expect((await send(complaint())).status).toBe(500);
      expect(sendRow().complainedAt).toBeNull();
      expect(seq().totalComplained).toBe(0);
      expect(rcpt().status).toBe("ACTIVE");
      expect(dom().reputationScore).toBe(100);

      expect((await send(complaint())).status).toBe(200);
      expect(seq().totalComplained).toBe(1);
      expect(rcpt().status).toBe("UNSUBSCRIBED");
      expect(dom().reputationScore).toBe(90);
    });
  });

  it("a retry after a partial failure still stops the recipient", async () => {
    fakeDb.failOnce("coldSequence", "update");
    expect((await send(bounce())).status).toBe(500);
    expect((await send(bounce())).status).toBe(200);

    expect(rcpt().status).toBe("BOUNCED");
  });

  it("processedAt failing after the commit: retry is 200 and applies nothing twice", async () => {
    fakeDb.failOnce("resendWebhookEvent", "update");
    expect((await send(bounce())).status).toBe(500);
    expect(seq().totalBounced).toBe(1);
    expect(processed()).toBeUndefined();

    expect((await send(bounce())).status).toBe(200);
    expectCleanBounce();
  });

  it("AC5: same svix-id redelivery after success is idempotent and writes nothing", async () => {
    await send(bounce());
    fakeDb.client.$transaction.mockClear();
    const writesBefore = fakeDb.writes();
    const callsBefore = fakeDb.tx.coldSend.updateMany.mock.calls.length;

    const again = await send(bounce());
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ received: true, idempotent: true });
    expect(fakeDb.client.$transaction).not.toHaveBeenCalled();
    expect(fakeDb.tx.coldSend.updateMany.mock.calls.length).toBe(callsBefore);
    expect(fakeDb.writes()).toEqual(writesBefore);
    expectCleanBounce();
  });

  it("AC5: a second bounce with a different svix-id does not count or penalise again", async () => {
    await send(bounce(), "msg_a");
    const again = await send(bounce(), "msg_b");
    expect(again.status).toBe(200);
    expect(seq().totalBounced).toBe(1);
    expect(dom().reputationScore).toBe(98);
    expect(rcpt()).toMatchObject({ status: "BOUNCED", nextSendAt: null });
    expect(processed("msg_b")).toBeInstanceOf(Date);
  });

  it("AC5: a second complaint with a different svix-id does not count or penalise again", async () => {
    await send(complaint(), "msg_a");
    await send(complaint(), "msg_b");
    expect(seq().totalComplained).toBe(1);
    expect(dom().reputationScore).toBe(90);
  });

  it("AC6: a stale read (other delivery committed first) is a no-op inside the write", async () => {
    // State after the other delivery committed.
    const bouncedAt = new Date("2026-11-28T09:00:00Z");
    fakeDb.reset();
    seedAll(98);
    await fakeDb.client.coldSend.updateMany({ where: { id: "cs-1" }, data: { bouncedAt, status: "BOUNCED" } });
    await fakeDb.client.coldSequence.update({ where: { id: "seq-1" }, data: { totalBounced: 1 } });
    await fakeDb.client.coldRecipient.update({ where: { id: "rcpt-1" }, data: { status: "BOUNCED", nextSendAt: null } });
    const stale = { ...sendRow(), bouncedAt: null, status: "SENT" };
    fakeDb.client.coldSend.findUnique.mockImplementationOnce(() => Promise.resolve(stale) as never);
    fakeDb.client.coldRecipient.update.mockClear();
    fakeDb.tx.coldRecipient.update.mockClear();
    fakeDb.tx.coldEmailDomain.update.mockClear();
    fakeDb.tx.coldSequence.update.mockClear();

    const res = await send(bounce());
    expect(res.status).toBe(200);
    expect(fakeDb.tx.coldSend.updateMany).toHaveBeenCalledTimes(1);
    expect(seq().totalBounced).toBe(1);
    expect(dom().reputationScore).toBe(98);
    expect(fakeDb.tx.coldSequence.update).not.toHaveBeenCalled();
    expect(fakeDb.tx.coldRecipient.update).not.toHaveBeenCalled();
    expect(fakeDb.tx.coldEmailDomain.update).not.toHaveBeenCalled();
    expect(sendRow().bouncedAt).toEqual(bouncedAt);
    expect(processed()).toBeInstanceOf(Date);
  });

  it("AC6: two concurrent bounces apply the outcomes once", async () => {
    // Barrier: both deliveries read the ColdSend (bouncedAt still null) before either
    // reaches its transaction, so only the guard inside the write can separate them.
    const read = fakeDb.client.coldSend.findUnique.getMockImplementation()!;
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fakeDb.client.coldSend.findUnique.mockImplementation((args) => {
      const row = read(args);
      if (++arrived === 2) release();
      return gate.then(() => row) as never;
    });
    const [a, b] = await Promise.all([send(bounce(), "msg_a"), send(bounce(), "msg_b")]);
    expect([a.status, b.status]).toEqual([200, 200]);
    // Both really reached the guarded write (neither short-circuited on the pre-check)...
    const results = await Promise.all(fakeDb.tx.coldSend.updateMany.mock.results.map((r) => r.value));
    expect(results).toHaveLength(2);
    // ...and exactly one won it.
    expect(results.filter((r) => (r as { count: number }).count === 1)).toHaveLength(1);
    expect(seq().totalBounced).toBe(1);
    expect(dom().reputationScore).toBe(98);
    expect(rcpt()).toMatchObject({ status: "BOUNCED", nextSendAt: null });
    expect(processed("msg_a")).toBeInstanceOf(Date);
    expect(processed("msg_b")).toBeInstanceOf(Date);
  });

  it("every cold write goes through tx, none through the client", async () => {
    await send(bounce());
    const { client, tx } = fakeDb;
    expect(client.coldSend.updateMany).not.toHaveBeenCalled();
    expect(client.coldSequence.update).not.toHaveBeenCalled();
    expect(client.coldRecipient.update).not.toHaveBeenCalled();
    expect(client.coldEmailDomain.update).not.toHaveBeenCalled();
    expect(client.coldEmailSender.findUnique).not.toHaveBeenCalled();
    expect(client.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.coldSend.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.coldSequence.update).toHaveBeenCalledTimes(1);
    expect(tx.coldRecipient.update).toHaveBeenCalledTimes(1);
    expect(tx.coldEmailDomain.update).toHaveBeenCalledTimes(1);
  });

  it.each([
    [bounce, 2],
    [() => payload("email.complained"), 10],
  ])("the reputation penalty is an atomic decrement, not a read-modify-write (lost-update guard)", async (body, n) => {
    await send(body());
    expect(fakeDb.tx.coldEmailDomain.update).toHaveBeenNthCalledWith(1, {
      where: { id: "dom-1" },
      data: { reputationScore: { decrement: n } },
    });
    expect(fakeDb.tx.coldEmailDomain.findUnique).not.toHaveBeenCalled();
  });

  it("the guard is part of the write's WHERE (not only a prior read)", async () => {
    await send(bounce());
    expect(fakeDb.tx.coldSend.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "cs-1", bouncedAt: null } }),
    );
  });

  describe("other events (AC 7)", () => {
    it.each([
      ["email.delivered", "deliveredAt", "totalDelivered", undefined],
      ["email.opened", "openedAt", "totalOpened", "openCount"],
      ["email.clicked", "clickedAt", "totalClicked", "clickCount"],
    ] as const)("%s sent twice with distinct svix-ids counts once", async (type, stamp, counter, count) => {
      await send(evt(type), "msg_a");
      await send(evt(type), "msg_b");
      expect(sendRow()[stamp]).toBeInstanceOf(Date);
      expect(seq()[counter]).toBe(1);
      if (count) expect(sendRow()[count]).toBe(1);
      expect(rcpt().status).toBe("ACTIVE");
      expect(dom().reputationScore).toBe(100);
    });

    it.each([
      ["email.delivered", "deliveredAt", "totalDelivered"],
      ["email.opened", "openedAt", "totalOpened"],
      ["email.clicked", "clickedAt", "totalClicked"],
    ] as const)("%s: sequence write failing persists no timestamp; retry applies both", async (type, stamp, counter) => {
      fakeDb.failOnce("coldSequence", "update");
      expect((await send(evt(type))).status).toBe(500);
      expect(sendRow()[stamp]).toBeNull();
      expect(sendRow().status).toBe("SENT");
      expect(seq()[counter]).toBe(0);

      expect((await send(evt(type))).status).toBe(200);
      expect(sendRow()[stamp]).toBeInstanceOf(Date);
      expect(seq()[counter]).toBe(1);
    });

    it.each(["email.unsubscribed", "contact.unsubscribed"])("%s stops the recipient; a second is a no-op", async (type) => {
      await send(evt(type), "msg_a");
      expect(rcpt()).toMatchObject({ status: "UNSUBSCRIBED", nextSendAt: null });
      expect(seq().totalUnsubscribed).toBe(1);
      expect(sendRow().status).toBe("BOUNCED");

      await send(evt(type), "msg_b");
      expect(seq().totalUnsubscribed).toBe(1);
    });

    it("unsubscribe on an already BOUNCED send is a no-op", async () => {
      await send(bounce(), "msg_a");
      await send(evt("email.unsubscribed"), "msg_b");
      expect(seq().totalUnsubscribed).toBe(0);
      expect(rcpt().status).toBe("BOUNCED");
    });

    it("unsubscribe: the status guard is enforced inside the write (stale read)", async () => {
      await send(bounce(), "msg_a");
      const stale = { ...sendRow(), status: "SENT" };
      fakeDb.client.coldSend.findUnique.mockImplementationOnce(() => Promise.resolve(stale) as never);
      expect((await send(evt("email.unsubscribed"), "msg_b")).status).toBe(200);
      expect(seq().totalUnsubscribed).toBe(0);
      expect(rcpt().status).toBe("BOUNCED");
    });

    it("unsubscribe with a failing sequence write rolls the recipient stop back", async () => {
      fakeDb.failOnce("coldSequence", "update");
      expect((await send(evt("email.unsubscribed"))).status).toBe(500);
      expect(rcpt().status).toBe("ACTIVE");
      expect(sendRow().status).toBe("SENT");
      expect((await send(evt("email.unsubscribed"))).status).toBe(200);
      expect(rcpt().status).toBe("UNSUBSCRIBED");
      expect(seq().totalUnsubscribed).toBe(1);
    });
  });

  it("an unrelated event type opens no transaction", async () => {
    const res = await send(evt("email.sent"));
    expect(res.status).toBe(200);
    expect(fakeDb.client.$transaction).not.toHaveBeenCalled();
    expect(processed()).toBeInstanceOf(Date);
  });

  it("a send with no sender still applies the other outcomes and skips the domain", async () => {
    fakeDb.reset();
    seedAll();
    await fakeDb.client.coldSend.update({ where: { id: "cs-1" }, data: { senderId: null } });
    fakeDb.client.coldSend.update.mockClear();
    expect((await send(bounce())).status).toBe(200);
    expect(seq().totalBounced).toBe(1);
    expect(rcpt().status).toBe("BOUNCED");
    expect(dom().reputationScore).toBe(100);
  });

  it("cross-tenant: a payload naming org-a's ids does not touch org-a's rows", async () => {
    fakeDb.seed("coldSend", {
      id: "cs-a", providerMessageId: "email-a", sequenceId: "seq-a", recipientId: "rcpt-a",
      senderId: "snd-a", status: "SENT", bouncedAt: null, complainedAt: null,
    });
    fakeDb.seed("coldSequence", { id: "seq-a", organizationId: "org-a", totalBounced: 0 });
    fakeDb.seed("coldRecipient", { id: "rcpt-a", organizationId: "org-a", status: "ACTIVE", nextSendAt: NEXT });
    fakeDb.seed("coldEmailSender", { id: "snd-a", domainId: "dom-a" });
    fakeDb.seed("coldEmailDomain", { id: "dom-a", organizationId: "org-a", reputationScore: 100, status: "ACTIVE" });

    const body = payload("email.bounced", {
      organizationId: "org-a", sequenceId: "seq-a", recipientId: "rcpt-a", senderId: "snd-a", domainId: "dom-a",
    });
    expect((await send(body)).status).toBe(200);

    expectCleanBounce();
    expect(seq("seq-a").totalBounced).toBe(0);
    expect(rcpt("rcpt-a")).toMatchObject({ status: "ACTIVE", nextSendAt: NEXT });
    expect(dom("dom-a")).toMatchObject({ reputationScore: 100, status: "ACTIVE" });
    expect(fakeDb.rows("coldSend").find((r) => r.id === "cs-a")!.bouncedAt).toBeNull();
  });
});
