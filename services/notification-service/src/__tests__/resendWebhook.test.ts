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
import { isSuppressed } from "../lib/email.js";
import resendWebhookRouter from "../routes/resendWebhook.js";

vi.mock("@callora/shared", async () => ({ ...(await vi.importActual<object>("@callora/shared")), prisma: (await import("./helpers/fakePrisma.js")).fakeDb.client }));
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
    data: {
      email_id: "email-abc",
      to: ["Gone@Example.test"],
      from: "Acme <hi@acme.test>",
      subject: "Hi",
      // Only a permanent bounce has effects (CAL-033); `data` can override this.
      ...(type === "email.bounced" ? { bounce: { type: "Permanent" } } : {}),
      ...data,
    },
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
    expect(fakeDb.client.emailSuppression.create).toHaveBeenCalledTimes(1);
    expect(fakeDb.client.emailSuppression.updateMany).not.toHaveBeenCalled();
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
    fakeDb.failOnce("emailSuppression", "create", "connection to db-host-7 refused");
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

  // The unconditional `upsert` can weaken a stored reason (CAL-033), so it is gone.
  const expectNoUpsert = () => expect(fakeDb.client.emailSuppression.upsert).not.toHaveBeenCalled();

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
    expectNoUpsert();
  });

  it("writes a global row for a bounce with no EmailLog", async () => {
    const res = await send(bounce());

    expect(res.status).toBe(200);
    expect(suppressions()).toEqual([globalRow("BOUNCED")]);
    expectNoUpsert();
  });

  it("writes a global row for every complaint, even when the email belongs to an org", async () => {
    fakeDb.seed("emailLog", orgLog());
    const res = await send(payload("email.complained"));

    expect(res.status).toBe(200);
    expect(suppressions()).toEqual([globalRow("COMPLAINED")]);
    expect(fakeDb.rows("emailLog")[0].status).toBe("COMPLAINED");
    expectNoUpsert();
  });

  it("strengthens the existing global row instead of adding another", async () => {
    fakeDb.seed("emailSuppression", { id: "sup-global", ...globalRow("BOUNCED"), source: "OLD" });
    const res = await send(payload("email.complained"));

    expect(res.status).toBe(200);
    expect(fakeDb.client.emailSuppression.updateMany).toHaveBeenCalledWith({
      where: {
        email: "gone@example.test",
        organizationId: null,
        reason: { in: ["COMPLAINED", "UNSUBSCRIBED", "BOUNCED", "MANUAL"] },
      },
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

  it("does not suppress on email.delivery_delayed, and leaves the EmailLog alone (D-005)", async () => {
    fakeDb.seed("emailLog", orgLog());
    const res = await send(payload("email.delivery_delayed"));
    expect(res.status).toBe(200);
    expect(suppressions()).toEqual([]);
    expect(fakeDb.rows("emailLog")[0].status).toBe("SENT");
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

  it("never picks a tenant's EmailLog by recipient address: the bounce is unmatched and global", async () => {
    fakeDb.seed("emailLog", orgLog({ providerMessageId: null }));
    await send(bounce());
    expect(suppressions()).toEqual([globalRow("BOUNCED")]);
    expect(fakeDb.rows("emailLog")[0].status).toBe("SENT");
  });

  it.each([
    ["org-scoped", "org-1"],
    ["global", null],
  ])("upsertSuppression() lower-cases the address for an %s row", async (_label, organizationId) => {
    const args = { organizationId, reason: "BOUNCED" as const, source: "RESEND_WEBHOOK" };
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
    expect(fakeDb.client.emailSuppression.create).toHaveBeenCalledTimes(1);
    expect(fakeDb.client.emailSuppression.create.mock.calls[0][0].data).toEqual({
      email: "gone@example.test",
      organizationId: "org-1",
      reason: "BOUNCED",
      source: "RESEND_WEBHOOK",
    });
    expect(fakeDb.client.emailSuppression.updateMany).not.toHaveBeenCalled();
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

  // Cold-send workers write no EmailLog, so the org must come from the ColdSend row.
  // Here org-b sent the cold email; org-a merely emailed the same person before.
  describe("cold send from org-b to an address that org-a has also emailed", () => {
    beforeEach(() => {
      fakeDb.seed("emailLog", orgLog({ id: "log-a", organizationId: "org-a", providerMessageId: "email-from-a" }));
      fakeDb.seed("coldSend", {
        id: "cs-b",
        organizationId: "org-b",
        email: "gone@example.test",
        providerMessageId: "email-abc",
        sequenceId: "seq-b",
        recipientId: "rcpt-b",
        senderId: null,
      });
      fakeDb.seed("coldSequence", { id: "seq-b", organizationId: "org-b", totalBounced: 0, totalOpened: 0 });
      fakeDb.seed("coldRecipient", { id: "rcpt-b", organizationId: "org-b", status: "ACTIVE" });
    });

    it("does not modify org-a's EmailLog", async () => {
      await send(bounce());
      expect(fakeDb.rows("emailLog")[0].status).toBe("SENT");
    });

    it("suppresses the address for org-b, not org-a", async () => {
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
      organizationId: "org-1",
      email: "gone@example.test",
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
      ["coldRecipient.updateMany", ["coldRecipient", "updateMany"]],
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
      fakeDb.tx.coldEmailDomain.updateMany.mockImplementationOnce(() => {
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
    fakeDb.client.coldRecipient.updateMany.mockClear();
    fakeDb.tx.coldRecipient.updateMany.mockClear();
    fakeDb.tx.coldEmailDomain.update.mockClear();
    fakeDb.tx.coldSequence.update.mockClear();

    const res = await send(bounce());
    expect(res.status).toBe(200);
    expect(fakeDb.tx.coldSend.updateMany).toHaveBeenCalledTimes(1);
    expect(seq().totalBounced).toBe(1);
    expect(dom().reputationScore).toBe(98);
    expect(fakeDb.tx.coldSequence.update).not.toHaveBeenCalled();
    expect(fakeDb.tx.coldRecipient.updateMany).not.toHaveBeenCalled();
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
    const { calls, results: all } = fakeDb.tx.coldSend.updateMany.mock;
    const results = await Promise.all(all.filter((_, i) => "bouncedAt" in calls[i][0]!.where!).map((r) => r.value));
    expect(results).toHaveLength(2);
    // ...and exactly one won it.
    expect(results.filter((r) => (r as { count: number }).count === 1)).toHaveLength(1);
    expect(seq().totalBounced).toBe(1);
    expect(dom().reputationScore).toBe(98);
    expect(rcpt()).toMatchObject({ status: "BOUNCED", nextSendAt: null });
    expect(processed("msg_a")).toBeInstanceOf(Date);
    expect(processed("msg_b")).toBeInstanceOf(Date);
  });

  describe("events in the wrong order (CAL-044)", () => {
    const later = (type: string, id: string) => send(payload(type), id);

    it.each([
      [["email.bounced", "email.delivered", "email.opened"], "BOUNCED", "BOUNCED"],
      [["email.complained", "email.delivered", "email.clicked", "email.bounced"], "COMPLAINED", "UNSUBSCRIBED"],
      [["email.clicked", "email.opened", "email.delivered"], "CLICKED", "ACTIVE"],
      [["email.complained", "email.unsubscribed"], "COMPLAINED", "UNSUBSCRIBED"],
      [["email.delivered", "email.opened", "email.clicked", "email.bounced", "email.complained"], "COMPLAINED", "UNSUBSCRIBED"],
    ])("%j: the email is %s, the person %s", async (types, status, person) => {
      for (const [i, type] of types.entries()) expect((await later(type, `msg_${i}`)).status).toBe(200);
      expect([sendRow().status, rcpt().status]).toEqual([status, person]);
    });

    it("each kind is still counted and dated, once", async () => {
      for (const [i, type] of ["email.bounced", "email.delivered", "email.delivered", "email.unsubscribed"].entries()) await later(type, `msg_${i}`);
      expect(seq()).toMatchObject({ totalBounced: 1, totalDelivered: 1, totalUnsubscribed: 0 });
      expect(sendRow().deliveredAt).toBeInstanceOf(Date);
    });

    it.each(["QUEUED", "UNKNOWN"])("an email that is %s keeps that status", async (status) => {
      await fakeDb.client.coldSend.updateMany({ where: { id: "cs-1" }, data: { status } });
      await later("email.opened", "msg_1");
      expect(sendRow()).toMatchObject({ status, openedAt: expect.any(Date) });
    });

    it.each([
      [true, "ACTIVE", "REPLIED"],
      [false, "ACTIVE", "ACTIVE"],
      [true, "UNSUBSCRIBED", "UNSUBSCRIBED"],
    ])("a click that Resend reports: stop on click %s, %s becomes %s", async (stopOnClick, before, after) => {
      await fakeDb.client.coldSequence.updateMany({ where: { id: "seq-1" }, data: { stopOnClick } });
      await fakeDb.client.coldRecipient.updateMany({ where: { id: "rcpt-1" }, data: { status: before } });
      await later("email.clicked", "msg_1");
      expect(rcpt().status).toBe(after);
    });

    it("no other email or person changes", async () => {
      fakeDb.seed("coldSend", { id: "cs-other", status: "SENT", providerMessageId: "other" });
      fakeDb.seed("coldRecipient", { id: "rcpt-other", status: "ACTIVE" });
      await fakeDb.client.coldSequence.updateMany({ where: { id: "seq-1" }, data: { stopOnClick: true } });
      for (const [i, type] of ["email.clicked", "email.bounced"].entries()) await later(type, `msg_${i}`);
      expect(fakeDb.rows("coldSend").find((r) => r.id === "cs-other")!.status).toBe("SENT");
      expect(fakeDb.rows("coldRecipient").find((r) => r.id === "rcpt-other")!.status).toBe("ACTIVE");
    });
  });

  it("every cold write goes through tx, none through the client", async () => {
    await send(bounce());
    const { client, tx } = fakeDb;
    expect(client.coldSend.updateMany).not.toHaveBeenCalled();
    expect(client.coldSequence.update).not.toHaveBeenCalled();
    expect(client.coldRecipient.updateMany).not.toHaveBeenCalled();
    expect(client.coldEmailDomain.update).not.toHaveBeenCalled();
    expect(client.coldEmailSender.findUnique).not.toHaveBeenCalled();
    expect(client.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.coldSend.updateMany).toHaveBeenCalledTimes(2); // the event, then the status
    expect(tx.coldSequence.update).toHaveBeenCalledTimes(1);
    expect(tx.coldRecipient.updateMany).toHaveBeenCalledTimes(1);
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
      id: "cs-a", organizationId: "org-a", email: "gone@example.test",
      providerMessageId: "email-a", sequenceId: "seq-a", recipientId: "rcpt-a",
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

describe("CAL-038: an event is attributed by message id to the org that sent the message", () => {
  const ADDRESS = "gone@example.test";
  const SENDER_TYPES = ["coldSend", "emailSend"] as const;
  type Table = "coldSend" | "emailSend" | "emailLog";

  const coldRow = (overrides: Record<string, unknown> = {}) => ({
    id: "cs-b",
    organizationId: "org-b",
    email: ADDRESS,
    providerMessageId: "email-abc",
    sequenceId: "seq-b",
    recipientId: "rcpt-b",
    senderId: "snd-b",
    status: "SENT",
    deliveredAt: null,
    openedAt: null,
    clickedAt: null,
    bouncedAt: null,
    complainedAt: null,
    ...overrides,
  });
  const sendRowB = (overrides: Record<string, unknown> = {}) => ({
    id: "es-b",
    campaignId: "camp-b",
    organizationId: "org-b",
    email: ADDRESS,
    providerMessageId: "email-abc",
    status: "SENT",
    deliveredAt: null,
    openedAt: null,
    clickedAt: null,
    bouncedAt: null,
    complainedAt: null,
    unsubscribedAt: null,
    ...overrides,
  });

  function seedCold(overrides: Record<string, unknown> = {}): void {
    fakeDb.seed("coldSend", coldRow(overrides));
    fakeDb.seed("coldSequence", {
      id: "seq-b", organizationId: "org-b",
      totalBounced: 0, totalComplained: 0, totalDelivered: 0, totalOpened: 0, totalClicked: 0,
    });
    fakeDb.seed("coldRecipient", { id: "rcpt-b", organizationId: "org-b", status: "ACTIVE" });
    fakeDb.seed("coldEmailSender", { id: "snd-b", domainId: "dom-b" });
    fakeDb.seed("coldEmailDomain", { id: "dom-b", reputationScore: 100, status: "ACTIVE", cooldownUntil: null });
  }
  function seedCampaignSend(overrides: Record<string, unknown> = {}): void {
    fakeDb.seed("emailSend", sendRowB(overrides));
    fakeDb.seed("emailCampaign", {
      id: "camp-b", organizationId: "org-b",
      totalDelivered: 0, totalOpened: 0, totalClicked: 0, totalBounced: 0, totalComplained: 0, totalUnsubscribed: 0,
    });
  }
  const seedSentBy: Record<(typeof SENDER_TYPES)[number], (o?: Record<string, unknown>) => void> = {
    coldSend: seedCold,
    emailSend: seedCampaignSend,
  };
  /** org-a merely emailed the same person, more recently, under another message id. */
  const bystander = () =>
    orgLog({ id: "log-a", organizationId: "org-a", providerMessageId: "email-from-a", createdAt: 900 });
  const logs = () => fakeDb.rows("emailLog");
  const logRow = (id: string) => logs().find((r) => r.id === id)!;
  const event = (id = "msg_evt_1") => fakeDb.rows("resendWebhookEvent").find((r) => r.id === `email:${id}`);
  const row = (organizationId: string | null, reason: string) => ({
    email: ADDRESS,
    organizationId,
    reason,
    source: "RESEND_WEBHOOK",
  });

  // AC 13, checked after every test here: no suppression call ever carries `organizationId: undefined`.
  afterEach(() => {
    const s = fakeDb.client.emailSuppression;
    const scopes: unknown[] = [
      ...s.updateMany.mock.calls.map(([a]) => a.where),
      ...s.findFirst.mock.calls.map(([a]) => a.where).filter((w) => w && !("OR" in w)),
      ...s.create.mock.calls.map(([a]) => a.data),
    ];
    expect(s.upsert).not.toHaveBeenCalled();
    for (const scope of scopes) {
      expect(scope).toHaveProperty("organizationId");
      expect((scope as { organizationId?: unknown }).organizationId).not.toBeUndefined();
    }
  });

  describe.each(SENDER_TYPES)("org-b sent it (%s), org-a has a newer EmailLog for the same address", (table) => {
    beforeEach(() => {
      seedSentBy[table]();
      fakeDb.seed("emailLog", bystander());
    });

    it("AC1/2: a permanent bounce writes exactly one suppression, for org-b, and nothing for org-a", async () => {
      expect((await send(payload("email.bounced"))).status).toBe(200);

      expect(suppressions()).toEqual([row("org-b", "BOUNCED")]);
      expect(logs()).toEqual([bystander()]);
      expect(fakeDb.client.emailLog.updateMany).not.toHaveBeenCalled();
      expect(fakeDb.client.emailLog.update).not.toHaveBeenCalled();
      const s = fakeDb.client.emailSuppression;
      expect(s.create).toHaveBeenCalledTimes(1);
      const writes = JSON.stringify([s.create.mock.calls, s.updateMany.mock.calls]);
      expect(writes).toContain("org-b");
      expect(writes).not.toContain("org-a");
    });

    it.each(["email.bounced", "email.opened"])(
      "AC12: %s ignores an org named anywhere in the payload",
      async (type) => {
        const named = { organizationId: "org-a", orgId: "org-a", tags: { organizationId: "org-a" } };
        expect((await send(payload(type, named, named))).status).toBe(200);

        expect(suppressions()).toEqual(type === "email.bounced" ? [row("org-b", "BOUNCED")] : []);
        expect(logs()).toEqual([bystander()]);
        for (const [org] of vi.mocked(emitTenantEvent).mock.calls) expect(org).toBe("org-b");
      },
    );
  });

  it("AC12: a payload naming an org does not scope an unmatched bounce or emit for an unmatched open", async () => {
    const named = { organizationId: "org-a", orgId: "org-a", tags: { organizationId: "org-a" } };
    await send(payload("email.bounced", named, named), "msg_b");
    await send(payload("email.opened", named, named), "msg_o");

    expect(suppressions()).toEqual([row(null, "BOUNCED")]);
    expect(emitTenantEvent).not.toHaveBeenCalled();
  });

  describe("tenant open and click events", () => {
    const events = [
      ["email.opened", "EMAIL_OPENED"],
      ["email.clicked", "EMAIL_CLICKED"],
    ] as const;

    it.each(events)("AC3: %s on a campaign send goes to org-b once, with no EmailLog at all", async (type, name) => {
      seedCampaignSend({ email: "Real@Example.test" });
      await send(payload(type));

      expect(emitTenantEvent).toHaveBeenCalledTimes(1);
      expect(emitTenantEvent).toHaveBeenCalledWith("org-b", name, {
        recipient: "real@example.test",
        providerMessageId: "email-abc",
      });
    });

    it.each(events)("AC3: %s on a campaign send goes to org-b once when org-a has a log", async (type, name) => {
      seedCampaignSend();
      fakeDb.seed("emailLog", bystander());
      await send(payload(type));

      expect(emitTenantEvent).toHaveBeenCalledTimes(1);
      expect(emitTenantEvent).toHaveBeenCalledWith("org-b", name, { recipient: ADDRESS, providerMessageId: "email-abc" });
      expect(logs()).toEqual([bystander()]);
    });

    it.each(events)("AC4: %s on a cold send emits for no org", async (type) => {
      seedCold();
      // Attributable to org-b, so only the cold branch keeps the event from being sent.
      fakeDb.seed("emailLog", orgLog({ organizationId: "org-b" }), bystander());
      await send(payload(type));

      expect(emitTenantEvent).not.toHaveBeenCalled();
    });
  });

  describe("AC5: only an EmailLog matches", () => {
    it("a late delivery or bounce doesn't hide the complaint (CAL-044)", async () => {
      for (const [i, type] of ["email.complained", "email.bounced", "email.delivered"].entries()) await send(payload(type), `msg_${i}`);
      expect(logRow("log-1").status).toBe("COMPLAINED");
    });

    beforeEach(() =>
      fakeDb.seed(
        "emailLog",
        orgLog(),
        orgLog({ id: "log-2", createdAt: 200 }),
        orgLog({ id: "log-other", providerMessageId: "email-other" }),
      ),
    );

    it.each([
      ["email.bounced", "BOUNCED"],
      ["email.complained", "COMPLAINED"],
      ["email.delivered", "DELIVERED"],
    ])("%s sets every matching row to %s and no other row", async (type, status) => {
      await send(payload(type));

      expect(logRow("log-1").status).toBe(status);
      expect(logRow("log-2").status).toBe(status);
      expect(logRow("log-other").status).toBe("SENT");
      if (status === "BOUNCED") expect(suppressions()).toEqual([row("org-1", "BOUNCED")]);
    });

    it.each([
      ["email.opened", "EMAIL_OPENED"],
      ["email.clicked", "EMAIL_CLICKED"],
    ])("%s is sent to org-1", async (type, name) => {
      await send(payload(type));
      expect(emitTenantEvent).toHaveBeenCalledTimes(1);
      expect(emitTenantEvent).toHaveBeenCalledWith("org-1", name, { recipient: ADDRESS, providerMessageId: "email-abc" });
    });
  });

  it.each(["id", "message_id"])("finds the sending org through data.%s when there is no email_id", async (field) => {
    seedCold();
    await send(payload("email.bounced", { email_id: undefined, [field]: "email-abc" }));
    expect(suppressions()).toEqual([row("org-b", "BOUNCED")]);
  });

  describe("AC6: which address is suppressed", () => {
    const seedOne: Record<Table, (address: string) => void> = {
      coldSend: (email) => seedCold({ email }),
      emailSend: (email) => seedCampaignSend({ email }),
      emailLog: (recipient) => fakeDb.seed("emailLog", orgLog({ organizationId: "org-b", recipient })),
    };

    it.each<Table>(["coldSend", "emailSend", "emailLog"])(
      "takes it from the matched %s row, lower-cased, not from data.to",
      async (table) => {
        seedOne[table]("Real@Example.test");
        await send(payload("email.bounced", { to: ["alias@example.test"] }));
        expect(suppressions()).toEqual([{ ...row("org-b", "BOUNCED"), email: "real@example.test" }]);
      },
    );

    it("uses data.to when the matching rows conflict", async () => {
      seedCold({ email: "cold@example.test" });
      fakeDb.seed("emailLog", orgLog({ organizationId: "org-a", recipient: "log@example.test" }));
      await send(payload("email.bounced", { to: ["Alias@Example.test"] }));
      expect(suppressions()).toEqual([{ ...row(null, "BOUNCED"), email: "alias@example.test" }]);
    });

    it.each(["email.bounced", "email.complained"])(
      "%s with no address anywhere writes no suppression and returns 200",
      async (type) => {
        seedCold();
        fakeDb.seed("emailLog", orgLog({ organizationId: "org-a" }));
        const res = await send(payload(type, { to: [] }));
        expect(res.status).toBe(200);
        expect(suppressions()).toEqual([]);
      },
    );
  });

  describe("AC7/8: unmatched, while org-a has a log for the address", () => {
    const unmatched: Array<[string, Record<string, unknown>]> = [
      ["an unknown message id", { email_id: "email-unknown" }],
      ["no message id", { email_id: undefined }],
    ];
    beforeEach(() => fakeDb.seed("emailLog", bystander()));

    it.each(unmatched)("AC7: a bounce with %s is one global suppression and nothing else", async (_label, data) => {
      const res = await send(payload("email.bounced", data));

      expect(res.status).toBe(200);
      expect(suppressions()).toEqual([row(null, "BOUNCED")]);
      expect(logs()).toEqual([bystander()]);
      expect(emitTenantEvent).not.toHaveBeenCalled();
      expect(event()?.processedAt).toBeInstanceOf(Date);
    });

    it("AC7: with no message id, no ownership lookup is made (an undefined filter matches every row)", async () => {
      await send(payload("email.bounced", { email_id: undefined }));

      expect(fakeDb.client.coldSend.findUnique).not.toHaveBeenCalled();
      expect(fakeDb.client.emailSend.findUnique).not.toHaveBeenCalled();
      expect(fakeDb.client.emailLog.findMany).not.toHaveBeenCalled();
    });

    it.each(
      ["email.delivered", "email.opened", "email.clicked"].flatMap((type) =>
        unmatched.map(([label, data]) => [type, label, data] as const),
      ),
    )("AC8: %s with %s writes only the webhook event row and emits nothing", async (type, _label, data) => {
      expect((await send(payload(type, data))).status).toBe(200);

      expect(fakeDb.writes()).toEqual(["resendWebhookEvent.update", "resendWebhookEvent.upsert"]);
      expect(emitTenantEvent).not.toHaveBeenCalled();
    });
  });

  describe("AC9: a complaint is always global", () => {
    const cases: Array<[string, () => void, string]> = [
      ["org (EmailLog)", () => fakeDb.seed("emailLog", orgLog()), "COMPLAINED"],
      ["org (ColdSend)", () => (seedCold(), fakeDb.seed("emailLog", orgLog({ organizationId: "org-b" }))), "COMPLAINED"],
      ["org (EmailSend)", () => (seedCampaignSend(), fakeDb.seed("emailLog", orgLog({ organizationId: "org-b" }))), "COMPLAINED"],
      ["platform", () => fakeDb.seed("emailLog", orgLog({ organizationId: null })), "COMPLAINED"],
      ["unmatched", () => fakeDb.seed("emailLog", orgLog({ providerMessageId: "email-other" })), "SENT"],
      ["conflicting", () => (seedCold(), fakeDb.seed("emailLog", orgLog({ organizationId: "org-a" }))), "SENT"],
    ];

    it.each(cases)("%s: one global row, never an org-scoped one", async (_label, arrange, logStatus) => {
      arrange();
      expect((await send(payload("email.complained"))).status).toBe(200);

      expect(suppressions()).toEqual([row(null, "COMPLAINED")]);
      const s = fakeDb.client.emailSuppression;
      expect(s.create.mock.calls.map(([a]) => a.data?.organizationId)).toEqual([null]);
      expect(s.updateMany).not.toHaveBeenCalled();
      expect(logRow("log-1").status).toBe(logStatus);
    });
  });

  describe("AC10: platform (EmailLog with a null org)", () => {
    beforeEach(() => fakeDb.seed("emailLog", orgLog({ organizationId: null })));

    it("a bounce is global and updates the row's status", async () => {
      await send(payload("email.bounced"));
      expect(suppressions()).toEqual([row(null, "BOUNCED")]);
      expect(logRow("log-1").status).toBe("BOUNCED");
    });

    it.each(["email.opened", "email.clicked"])("%s emits no tenant event", async (type) => {
      await send(payload(type));
      expect(emitTenantEvent).not.toHaveBeenCalled();
    });
  });

  describe("AC11: conflicting ownership", () => {
    const orgALog = () => orgLog({ organizationId: "org-a" });
    const cases: Array<[string, () => void]> = [
      ["ColdSend org-b + EmailLog org-a", () => (seedCold(), fakeDb.seed("emailLog", orgALog()))],
      ["EmailSend org-b + EmailLog org-a", () => (seedCampaignSend(), fakeDb.seed("emailLog", orgALog()))],
      ["EmailLog org-a + EmailLog null", () => fakeDb.seed("emailLog", orgALog(), orgLog({ id: "log-2", organizationId: null }))],
      ["more than 20 EmailLog rows", () =>
        fakeDb.seed("emailLog", ...Array.from({ length: 21 }, (_, i) => orgLog({ id: `log-${i + 1}`, organizationId: "org-a" })))],
    ];

    it.each(cases)("%s: global suppression, no log change, one error without PII or secrets", async (_label, arrange) => {
      arrange();
      expect((await send(payload("email.bounced"))).status).toBe(200);

      expect(suppressions()).toEqual([row(null, "BOUNCED")]);
      expect(logs().map((l) => l.status)).toEqual(logs().map(() => "SENT"));
      expect(errorLog).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(errorLog.mock.calls).toLowerCase();
      expect(logged).toContain("conflicting");
      expect(logged).not.toContain("@");
      expect(logged).not.toContain("email-abc");
      for (const secret of Object.values(SECRETS)) expect(logged).not.toContain(secret.toLowerCase());
    });

    it.each(cases)("%s: an open emits no tenant event", async (_label, arrange) => {
      arrange();
      await send(payload("email.opened"));
      expect(emitTenantEvent).not.toHaveBeenCalled();
    });

    it("AC15: the ColdSend outcome still applies", async () => {
      seedCold();
      fakeDb.seed("emailLog", orgALog());
      await send(payload("email.bounced"));

      expect(fakeDb.rows("coldSend")[0]).toMatchObject({ status: "BOUNCED", bouncedAt: expect.any(Date) });
      expect(fakeDb.rows("coldSequence")[0].totalBounced).toBe(1);
      expect(fakeDb.rows("coldEmailDomain")[0].reputationScore).toBe(98);
    });

    it("AC15: the campaign stamp and counter still apply", async () => {
      seedCampaignSend();
      fakeDb.seed("emailLog", orgALog());
      await send(payload("email.bounced"));

      expect(fakeDb.rows("emailSend")[0]).toMatchObject({ status: "BOUNCED", bouncedAt: expect.any(Date) });
      expect(fakeDb.rows("emailCampaign")[0].totalBounced).toBe(1);
    });
  });

  describe("AC14: a failing ownership lookup", () => {
    const lookups = [
      ["coldSend", "findUnique"],
      ["emailSend", "findUnique"],
      ["emailLog", "findMany"],
    ] as const;

    it.each(lookups)("%s.%s fails: 500 and nothing written; the retry gives the normal result", async (model, method) => {
      seedCold();
      fakeDb.seed("emailLog", orgLog({ organizationId: "org-b" }), bystander());
      fakeDb.failOnce(model, method);

      expect((await send(payload("email.bounced"))).status).toBe(500);
      expect(fakeDb.writes()).toEqual(["resendWebhookEvent.upsert"]);
      expect(event()).toBeDefined();
      expect(event()?.processedAt).toBeUndefined();
      expect(suppressions()).toEqual([]);
      expect(logRow("log-1").status).toBe("SENT");

      expect((await send(payload("email.bounced"))).status).toBe(200);
      expect(suppressions()).toEqual([row("org-b", "BOUNCED")]);
      expect(logRow("log-1").status).toBe("BOUNCED");
      expect(logRow("log-a").status).toBe("SENT");
      expect(fakeDb.rows("coldSequence")[0].totalBounced).toBe(1);
      expect(event()?.processedAt).toBeInstanceOf(Date);
    });

    it.each(lookups)("%s.%s fails on a campaign open: no stamp, no event; the retry applies once", async (model, method) => {
      seedCampaignSend();
      fakeDb.failOnce(model, method);

      expect((await send(payload("email.opened"))).status).toBe(500);
      expect(fakeDb.rows("emailSend")[0].openedAt).toBeNull();
      expect(emitTenantEvent).not.toHaveBeenCalled();

      expect((await send(payload("email.opened"))).status).toBe(200);
      expect(fakeDb.rows("emailCampaign")[0].totalOpened).toBe(1);
      expect(emitTenantEvent).toHaveBeenCalledTimes(1);
    });
  });

  describe("AC15: outcomes on the matched send row", () => {
    it("the CAL-039 transaction still converges after a partial failure", async () => {
      seedCold();
      fakeDb.seed("emailLog", bystander());
      fakeDb.failOnce("coldSequence", "update");

      expect((await send(payload("email.bounced"))).status).toBe(500);
      expect(fakeDb.rows("coldSend")[0].bouncedAt).toBeNull();
      expect((await send(payload("email.bounced"))).status).toBe(200);

      expect(suppressions()).toEqual([row("org-b", "BOUNCED")]);
      expect(fakeDb.rows("coldSequence")[0].totalBounced).toBe(1);
      expect(fakeDb.rows("coldEmailDomain")[0].reputationScore).toBe(98);
      expect(logs()).toEqual([bystander()]);
    });

    it.each([
      ["email.delivered", "deliveredAt", "totalDelivered", "DELIVERED"],
      ["email.opened", "openedAt", "totalOpened", "OPENED"],
      ["email.clicked", "clickedAt", "totalClicked", "CLICKED"],
      ["email.bounced", "bouncedAt", "totalBounced", "BOUNCED"],
      ["email.complained", "complainedAt", "totalComplained", "COMPLAINED"],
      ["email.unsubscribed", "unsubscribedAt", "totalUnsubscribed", "UNSUBSCRIBED"],
    ])("campaign send: %s stamps the row and counts once", async (type, stamp, counter, status) => {
      seedCampaignSend();
      await send(payload(type), "msg_a");
      await send(payload(type), "msg_b");

      expect(fakeDb.rows("emailSend")[0]).toMatchObject({ status, [stamp]: expect.any(Date) });
      expect(fakeDb.rows("emailCampaign")[0][counter]).toBe(1);
    });

    it.each([
      [["email.bounced", "email.delivered", "email.opened"], "BOUNCED"],
      [["email.unsubscribed", "email.clicked"], "UNSUBSCRIBED"],
      [["email.unsubscribed", "email.complained", "email.bounced"], "COMPLAINED"],
      [["email.clicked", "email.delivered"], "CLICKED"],
    ])("campaign send: %j in this order ends as %s, and each counts (CAL-044)", async (types, status) => {
      seedCampaignSend();
      for (const [i, type] of types.entries()) await send(payload(type), `msg_${i}`);
      expect(fakeDb.rows("emailSend")[0].status).toBe(status);
      for (const type of types) {
        const kind = type.slice("email.".length);
        expect(fakeDb.rows("emailCampaign")[0][`total${kind[0].toUpperCase()}${kind.slice(1)}`]).toBe(1);
      }
    });

    it("when both tables match, only the ColdSend is handled", async () => {
      seedCold();
      seedCampaignSend();
      await send(payload("email.bounced"));

      expect(fakeDb.rows("coldSequence")[0].totalBounced).toBe(1);
      expect(fakeDb.rows("emailSend")[0].bouncedAt).toBeNull();
      expect(fakeDb.rows("emailCampaign")[0].totalBounced).toBe(0);
    });
  });

  describe("lookup cost", () => {
    it("reads each send table once per event", async () => {
      seedCold();
      await send(payload("email.bounced"));

      expect(fakeDb.client.coldSend.findUnique).toHaveBeenCalledTimes(1);
      expect(fakeDb.client.emailSend.findUnique).toHaveBeenCalledTimes(1);
      expect(fakeDb.client.emailLog.findMany).toHaveBeenCalledTimes(1);
      expect(fakeDb.client.emailLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { providerMessageId: "email-abc" }, take: 21 }),
      );
    });

    it.each(["email.sent", "email.unsubscribed", "contact.unsubscribed"])(
      "%s does not scan EmailLog",
      async (type) => {
        await send(payload(type));
        expect(fakeDb.client.emailLog.findMany).not.toHaveBeenCalled();
      },
    );
  });

  // The legal control: what the send paths actually ask before mailing (real isSuppressed).
  describe("end to end with isSuppressed", () => {
    const blocked = async (organizationId: string) => (await isSuppressed("Gone@Example.test", organizationId)).suppressed;

    it.each(SENDER_TYPES)("an attributed %s bounce blocks the sending org and not another org", async (table) => {
      seedSentBy[table]();
      fakeDb.seed("emailLog", bystander());
      expect(await blocked("org-b")).toBe(false);

      await send(payload("email.bounced"));

      expect(await blocked("org-b")).toBe(true);
      expect(await blocked("org-a")).toBe(false);
    });

    it("an unmatched bounce blocks both orgs", async () => {
      fakeDb.seed("emailLog", bystander());
      await send(payload("email.bounced"));

      expect(await blocked("org-b")).toBe(true);
      expect(await blocked("org-a")).toBe(true);
    });

    it("a complaint about org-b's message blocks every org", async () => {
      seedCold();
      await send(payload("email.complained"));

      expect(await blocked("org-b")).toBe(true);
      expect(await blocked("org-a")).toBe(true);
    });
  });
});
