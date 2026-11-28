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
  beforeEach(() => {
    fakeDb.seed("coldSend", {
      id: "cs-1",
      providerMessageId: "email-abc",
      sequenceId: "seq-1",
      recipientId: "rcpt-1",
      senderId: null,
    });
    fakeDb.seed("coldSequence", { id: "seq-1", totalBounced: 0 });
    fakeDb.seed("coldRecipient", { id: "rcpt-1", status: "ACTIVE", nextSendAt: new Date() });
  });

  it("a bounce stops the recipient and counts once, even if Svix retries", async () => {
    const first = await send(bounce());
    await send(bounce());

    expect(first.body).toMatchObject({ kind: "cold" });
    expect(fakeDb.rows("coldRecipient")[0]).toMatchObject({ status: "BOUNCED", nextSendAt: null });
    expect(fakeDb.rows("coldSequence")[0].totalBounced).toBe(1);
    expect(fakeDb.rows("resendWebhookEvent")[0].processedAt).toBeInstanceOf(Date);
  });

  // BUG (older than CAL-027, reachable now that deliveries verify): the ColdSend is
  // marked bounced first, so after a later write fails, the retry sees `bouncedAt`
  // and skips the rest. The recipient stays ACTIVE and the bounce is never counted.
  // Remove `.fails` once these writes are atomic or individually repeatable.
  it.fails("a retry after a partial failure still stops the recipient", async () => {
    fakeDb.failOnce("coldSequence", "update");
    expect((await send(bounce())).status).toBe(500);
    expect((await send(bounce())).status).toBe(200);

    expect(fakeDb.rows("coldRecipient")[0].status).toBe("BOUNCED");
  });
});
