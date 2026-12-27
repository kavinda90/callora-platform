/**
 * CAL-006 — Vapi webhook (/api/vapi/webhook): HMAC signature and idempotency.
 *
 * The verifier expects a hex HMAC-SHA256 of the raw body in `x-vapi-signature`
 * (optionally "sha256="-prefixed). Vapi only sends that if the server credential in
 * the Vapi dashboard is configured that way (HMAC, header x-vapi-signature, hex,
 * payload = body, no timestamp) — see CAL-029.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";

const SECRET = vi.hoisted(() => {
  const s = "vapi-webhook-test-secret";
  process.env.VAPI_WEBHOOK_SECRET = s; // read by requireEnv() at import time
  return s;
});

const m = vi.hoisted(() => ({
  callLog: { findUnique: vi.fn(), updateMany: vi.fn(async (_args: any) => ({ count: 1 })), update: vi.fn(async (_args: any) => ({})) },
  lead: { findUnique: vi.fn(async () => ({ organizationId: "org-1" })) },
  queueAdd: vi.fn(async () => ({})),
  findBooking: vi.fn(async (): Promise<{ id: string } | null> => null),
  attribute: vi.fn(async (_outcome: Record<string, unknown>) => undefined),
}));

vi.mock("@callora/shared", async () => ({ ...(await (await import("./helpers/realPhone")).realPhone()), prisma: {
  callLog: m.callLog, lead: m.lead, calendarBooking: { findFirst: m.findBooking },
  $transaction: (fn: (tx: unknown) => unknown) => fn({ callLog: m.callLog, organization: { findUnique: async () => ({ gdprDeletedAt: null }) } }),
}, isOrgClosed: async () => false }));
vi.mock("../lib/queue.js", () => ({ callQueue: { add: m.queueAdd } }));
vi.mock("../services/callTools.js", () => ({
  handleCheckAvailability: vi.fn(),
  handleBookMeeting: vi.fn(),
  handleLookupPricing: vi.fn(),
  handleSendFollowup: vi.fn(),
  handleEscalate: vi.fn(),
  handleLogFact: vi.fn(),
  handleFindSimilarCalls: vi.fn(),
}));
// The real one builds circuit breakers, which this mock of shared has no metric for.
vi.mock("../services/vapi.js", () => ({ VapiService: class {} }));
vi.mock("../services/promptResolver.js", () => ({ attributePromptOutcome: m.attribute }));
vi.mock("../services/transcriptRag.js", () => ({ indexCallTranscript: vi.fn(async () => undefined) }));
vi.mock("../services/callSignals.js", () => ({
  handleTranscriptTurn: vi.fn(async () => undefined),
  rollupTalkRatio: vi.fn(async () => undefined),
  saveFinalOptOut: vi.fn(async () => undefined),
}));

import webhookRouter from "../routes/webhook.js";

const fetchReal = globalThis.fetch;
const app = express();
app.use("/api/vapi", webhookRouter);

const hmac = (body: string, key = SECRET) => crypto.createHmac("sha256", key).update(body).digest("hex");

async function deliver(body: string, signature?: string) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/api/vapi/webhook",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
            ...(signature !== undefined ? { "x-vapi-signature": signature } : {}),
          },
        },
        (res) => {
          let raw = "";
          res.on("data", (c) => (raw += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
        }
      );
      req.on("error", reject);
      req.end(body);
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const endOfCall = (callId: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    message: {
      type: "end-of-call-report",
      call: { id: callId },
      endedReason: "voicemail",
      durationSeconds: 42,
      transcript: "AI: Hello. User: (voicemail)",
      cost: 0.12,
      ...extra,
    },
  });

beforeEach(() => {
  vi.clearAllMocks();
  m.callLog.findUnique.mockResolvedValue({ id: "cl-1", leadId: "lead-1", summary: null, duration: 0, createdAt: new Date() });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
});

describe("POST /api/vapi/webhook — signature", () => {
  it("accepts a correct hex HMAC of the raw body", async () => {
    const body = endOfCall("call-1");
    expect((await deliver(body, hmac(body))).status).toBe(200);
  });

  it('accepts the "sha256=" prefixed form', async () => {
    const body = endOfCall("call-1");
    expect((await deliver(body, `sha256=${hmac(body)}`)).status).toBe(200);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["wrong secret", "WRONG"],
    ["not hex", "zz-not-a-signature"],
  ])("rejects a %s signature with 401 and writes nothing", async (_label, sig) => {
    const body = endOfCall("call-1");
    const signature = sig === "WRONG" ? hmac(body, "attacker-secret") : (sig as string | undefined);
    const res = await deliver(body, signature);

    expect(res.status).toBe(401);
    expect(m.callLog.findUnique).not.toHaveBeenCalled();
    expect(m.callLog.updateMany).not.toHaveBeenCalled();
    expect(m.queueAdd).not.toHaveBeenCalled();
  });

  it("rejects a tampered body", async () => {
    const original = endOfCall("call-1");
    const tampered = original.replace('"call-1"', '"call-of-another-tenant"');
    expect((await deliver(tampered, hmac(original))).status).toBe(401);
    expect(m.callLog.updateMany).not.toHaveBeenCalled();
  });

  it("also guards mid-call tool calls (no signature → no tool runs)", async () => {
    const body = JSON.stringify({
      message: { type: "tool-calls", call: { id: "call-1" }, toolCalls: [{ function: { name: "book_meeting", arguments: "{}" } }] },
    });
    const { handleBookMeeting } = await import("../services/callTools.js");
    expect((await deliver(body)).status).toBe(401);
    expect(handleBookMeeting).not.toHaveBeenCalled();
  });
});

it("a request without a body or content type: 401", async () => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const res = await fetchReal(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/vapi/webhook`, { method: "POST", headers: { "x-vapi-signature": hmac("other") } });
  expect(res.status).toBe(401);
  await new Promise<void>((r) => server.close(() => r()));
});

describe("POST /api/vapi/webhook — end-of-call processing and idempotency", () => {
  it("claims the open call log and enqueues follow-up with a per-call job id", async () => {
    const body = endOfCall("call-7");
    await deliver(body, hmac(body));

    expect(m.callLog.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "cl-1", status: { in: ["IN_PROGRESS", "UNKNOWN"] } },
        data: expect.objectContaining({ status: "VOICEMAIL", duration: 42, vapiCostCents: 12 }),
      })
    );
    expect(m.queueAdd).toHaveBeenCalledWith(
      "callCompleted",
      expect.objectContaining({ vapiCallId: "call-7", callLogId: "cl-1" }),
      { jobId: "callCompleted-call-7", attempts: 3, backoff: { type: "exponential", delay: 60_000 } }
    );
  });

  it("a redelivered event updates the same row and reuses the same job id (BullMQ dedupes it)", async () => {
    const body = endOfCall("call-8");
    await deliver(body, hmac(body));
    m.callLog.updateMany.mockResolvedValueOnce({ count: 0 });
    await deliver(body, hmac(body));

    expect(m.callLog.update.mock.calls.map((c) => c[0].where)).toEqual([{ vapiCallId: "call-8" }]);
    const jobIds = m.queueAdd.mock.calls.map((c: any[]) => c[2].jobId);
    expect(new Set(jobIds)).toEqual(new Set(["callCompleted-call-8"]));
  });

  it("\"ended\" without the report changes nothing; the report's job is one BullMQ accepts (CAL-037)", async () => {
    const ended = JSON.stringify({ message: { type: "status-update", call: { id: "call-9", status: "ended" } } });
    const report = endOfCall("call-9");
    expect((await deliver(ended, hmac(ended))).body).toEqual({ ok: true, ignored: true });
    expect(m.callLog.updateMany).not.toHaveBeenCalled();
    expect(m.attribute).not.toHaveBeenCalled();
    await deliver(report, hmac(report));
    await deliver(ended, hmac(ended));
    expect(m.callLog.updateMany).toHaveBeenCalledTimes(1);
    const options = m.queueAdd.mock.calls.map((c: any[]) => c[2]);
    expect(options.map((o) => o.jobId)).toEqual(["callCompleted-call-9"]);
    const { acceptedByBullMQ } = await vi.importActual<any>("../../../../tests/_helpers/bullmq-accepts");
    expect(acceptedByBullMQ(options[0])).toBe(true);
  });

  it("Redis away: Vapi gets its answer", async () => {
    m.queueAdd.mockImplementationOnce(() => new Promise(() => undefined) as never);
    const body = endOfCall("call-7");
    expect((await deliver(body, hmac(body))).status).toBe(200);
  });

  it("a booking that can't be looked up: 500 before anything is written, so Vapi sends it again", async () => {
    m.findBooking.mockRejectedValueOnce(new Error("down"));
    const body = endOfCall("call-7");
    expect((await deliver(body, hmac(body))).status).toBe(500);
    expect(m.callLog.updateMany).not.toHaveBeenCalled();
    expect(m.queueAdd).not.toHaveBeenCalled();
  });

  it.each([
    ["not interested", null, { qualified: false, booked: false, rejected: true }],
    ["I'm interested", null, { qualified: true, booked: false, rejected: false }],
    ["Tuesday at ten", { id: "b1" }, { qualified: true, booked: true, rejected: false }],
    ["who is this?", null, { qualified: false, booked: false, rejected: false }],
  ])("the prompt statistics get the same judgement: %s", async (words, booking, expected) => {
    m.findBooking.mockResolvedValueOnce(booking);
    m.attribute.mockClear();
    const body = JSON.stringify({ message: { type: "end-of-call-report", call: { id: "call-7" }, transcript: `AI: a demo?\nUser: ${words}` } });
    await deliver(body, hmac(body));
    expect(m.attribute).toHaveBeenCalledWith(expect.objectContaining(expected));
  });

  it("ignores events for calls it never placed (no row created)", async () => {
    m.callLog.findUnique.mockResolvedValue(null);
    const body = endOfCall("call-unknown");
    const res = await deliver(body, hmac(body));

    expect(res.status).toBe(200);
    expect(m.callLog.updateMany).not.toHaveBeenCalled();
    expect(m.queueAdd).not.toHaveBeenCalled();
  });

  it("ignores non-final status updates", async () => {
    const body = JSON.stringify({ message: { type: "status-update", call: { id: "call-9", status: "in-progress" } } });
    const res = await deliver(body, hmac(body));
    expect(res.status).toBe(200);
    expect(m.callLog.updateMany).not.toHaveBeenCalled();
  });
});
