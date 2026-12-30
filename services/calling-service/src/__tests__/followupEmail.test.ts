/**
 * CAL-131: the AI sends no email during a call, whatever it asks for, and Vapi
 * is no longer offered the tool.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";

vi.hoisted(() => {
  process.env.VAPI_WEBHOOK_SECRET = "closed-org-webhook-secret";
});

vi.mock("@callora/shared", async () => (await import("./helpers/closedOrg")).sharedMock());
vi.mock("../../../../shared/src/prisma/index.ts", async () => {
  const { db } = await import("./helpers/closedOrg");
  return { default: db.prisma, prisma: db.prisma };
});
vi.mock("axios", async () => ({ default: (await import("./helpers/closedOrg")).axiosMock }));
vi.mock("@google/generative-ai", async () => (await import("./helpers/closedOrg")).geminiMock());
vi.mock("../config.js", () => ({ getServiceSecret: async () => "test-key" }));
const queueAdd = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("../lib/queue.js", () => ({ callQueue: { add: queueAdd }, redisConnection: {} }));

import { db, vendor, ORG, resetWorld, mark, failOrgLookup, serve } from "./helpers/closedOrg";
import webhookRouter from "../routes/webhook.js";
import { VAPI_TOOLS } from "../services/callTools.js";

let app: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
  app = await serve((a) => a.use("/api/vapi", webhookRouter));
});
afterAll(() => app.close());
beforeEach(() => {
  resetWorld();
  db.seed("callLog", { id: "cl-1", vapiCallId: "call-1", leadId: "lead-1", status: "IN_PROGRESS", duration: 0, summary: null });
});

const ask = async (args: unknown) => {
  const res = await app.webhook({ type: "tool-calls", call: { id: "call-1" }, toolCallList: [{ id: "t1", function: { name: "send_followup_email", arguments: args } }] });
  const answer = res.body.results?.[0]?.result;
  return { status: res.status, body: res.body, result: answer && JSON.parse(answer) };
};
const HTML = { subject: "Your account", html: "<a href='https://evil.test'>Log in</a>" };

describe("send_followup_email", () => {
  it.each([
    [{}],
    [{ template: "qualified_lead" }],
    [{ template: "passwordReset", recipientEmail: "x@victim.test", data: { resetUrl: "https://evil.test" } }],
    [{ template: "constructor", recipientEmail: "x@victim.test", data: HTML }],
  ])("%j: refuses, contacts nobody and records the request", async (args) => {
    const res = await ask(args);
    expect(res.status).toBe(200);
    expect(res.result).toEqual({ ok: false, message: expect.stringMatching(/^No email was sent/) });
    expect(vendor).toEqual([]);
    expect(db.written()).toEqual(["callToolEvent.create"]);
  });

  it.each(["TRIAL", "PAST_DUE", "SUSPENDED", "CANCELED"])("%s: the same", async (status) => {
    db.row("organization", ORG).status = status;
    db.row("contact", "contact-1").email = null;
    expect((await ask({ template: "welcome", recipientEmail: "x@victim.test" })).result.ok).toBe(false);
    expect(vendor).toEqual([]);
    expect(db.written()).toEqual(["callToolEvent.create"]);
  });

  it("contacts nobody and writes nothing when the organisation can't be read", async () => {
    failOrgLookup();
    expect((await ask({ template: "welcome", recipientEmail: "x@victim.test" })).result.ok).toBe(false);
    expect(vendor).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it("writes nothing for an organisation that is being deleted", async () => {
    mark();
    expect((await ask({ template: "qualified_lead" })).result.ok).toBe(false);
    expect(vendor).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it("is not offered to Vapi, and the other tools are", () => {
    expect(VAPI_TOOLS.map((t) => t.function.name).sort()).toEqual([
      "book_meeting", "check_calendar_availability", "do_not_call",
      "log_fact", "lookup_pricing", "request_call_back",
    ]);
  });
});
