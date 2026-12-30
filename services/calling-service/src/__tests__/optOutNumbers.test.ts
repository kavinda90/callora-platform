import { describe, it, expect, vi, beforeEach } from "vitest";

// CAL-089 / CAL-093: which lead decides on consent, and opt-outs that must hold
// however the number was typed.

const m = vi.hoisted(() => ({
  prisma: {
    organization: { findUnique: vi.fn() },
    callLog: { count: vi.fn(), findUnique: vi.fn() },
    lead: { findFirst: vi.fn(), update: vi.fn() },
    orgVapiNumber: { findUnique: vi.fn() },
    localPresenceNumber: { findFirst: vi.fn(), update: vi.fn() },
    dNCEntry: { findFirst: vi.fn() },
    dncEntry: { findMany: vi.fn(), upsert: vi.fn(), updateMany: vi.fn() },
    callSignal: { create: vi.fn() },
    contactAttempt: { count: vi.fn(async () => 0) },
    subscription: { findUnique: vi.fn(async () => null) },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
  },
  createCall: vi.fn(),
  endCall: vi.fn(),
  chargeInTx: vi.fn(),
}));

vi.mock("@callora/shared", async () => ({
  ...(await (await import("./helpers/realPhone")).realPhone()),
  prisma: m.prisma,
  reserveSpend: async () => null,
  releaseSpend: async () => undefined,
  refusalAnswer: () => null,
  // The claim around a dial (CAL-081); its own tests are in callClaim.test.ts.
  claimStep: async () => "attempt-1",
  chargeInTx: m.chargeInTx,
  markAccepted: async () => true,
  markUnknown: async () => true,
  releaseStep: async () => true,
  isOrgClosed: async () => false,
  isOrgBlocked: async () => false,
  QuotaExceededError: class extends Error {},
  ConsentRequiredError: class extends Error {
    name = "ConsentRequiredError";
    constructor(public reason: string, public leadId?: string) {
      super(reason);
    }
  },
  DNCBlockedError: class extends Error {
    name = "DNCBlockedError";
    constructor(public source: string, public leadId?: string) {
      super(source);
    }
  },
  timeVendorCall: async (...a: unknown[]) => (a[a.length - 1] as () => unknown)(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  setCircuitBreakerState: vi.fn(),
  scrubBrandStrings: (s: string) => s,
}));
vi.mock("../services/vapiClient.js", () => ({
  createCall: m.createCall,
  assertVapiReady: async () => undefined,
  getCall: vi.fn(),
}));
vi.mock("axios", () => ({ default: { post: m.endCall } }));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "test-key" }));
vi.mock("../services/numberProvisioner.js", () => ({
  pickPoolNumber: async () => ({ vapiPhoneNumberId: "ph_pool", e164: "+14155551111" }),
  getProvisioningMode: () => "pool",
}));

import { VapiService } from "../services/vapi.js";
import { handleTranscriptTurn } from "../services/callSignals.js";

const cfg = { aiCallerName: "A", aiCallerCompany: "B", aiCallerPhone: "", aiSystemPrompt: "p" };
const dial = (phone = "(415) 555-0101", leadId = "lead_1") =>
  new VapiService().placeCall(phone, "Biz", cfg, "org_1", leadId, { kind: "demo", attempt: 0 });

beforeEach(() => {
  vi.clearAllMocks();
  process.env.DNC_HASH_PEPPER = "test-pepper";
  m.prisma.organization.findUnique.mockResolvedValue({ status: "ACTIVE", sandboxMode: false });
  m.prisma.orgVapiNumber.findUnique.mockResolvedValue(null);
  m.prisma.localPresenceNumber.findFirst.mockResolvedValue(null);
  m.prisma.dNCEntry.findFirst.mockResolvedValue(null);
  m.prisma.dncEntry.findMany.mockResolvedValue([]);
  m.prisma.$queryRaw.mockResolvedValue([]);
  m.prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({ ...m.prisma, callLog: { upsert: async () => ({ id: "log_1" }) } }),
  );
  m.prisma.lead.findFirst.mockResolvedValue({ id: "lead_1", phone: "4155550101", consentGiven: true, doNotCall: false });
  m.createCall.mockResolvedValue({ id: "vapi_1" });
});

const refused = async (p: Promise<unknown>, reason: string) => {
  await expect(p).rejects.toMatchObject({ name: "ConsentRequiredError", reason });
  expect(m.createCall).not.toHaveBeenCalled();
  expect(m.chargeInTx).not.toHaveBeenCalled();
};

describe("consent and opt-out before a call", () => {
  it("control: dials a lead with consent and no opt-out", async () => {
    await expect(dial()).resolves.toEqual({ vapiCallId: "vapi_1", callLogId: "log_1" });
    expect(m.createCall).toHaveBeenCalledOnce();
  });

  it("asks the lead being called, scoped to the organisation, not its number", async () => {
    await dial("(415) 555-0101", "lead_7");
    expect(m.prisma.lead.findFirst.mock.calls[0][0].where).toEqual({
      id: "lead_7",
      organizationId: "org_1",
    });
  });

  it("refuses a lead without consent", async () => {
    m.prisma.lead.findFirst.mockResolvedValue({ id: "lead_1", phone: "4155550101", consentGiven: false, doNotCall: false });
    await refused(dial(), "NO_CONSENT");
  });

  it("refuses when the lead can't be found", async () => {
    m.prisma.lead.findFirst.mockResolvedValue(null);
    await refused(dial(), "NO_CONSENT");
  });

  it("refuses without a lead id, and never queries with an undefined one", async () => {
    await refused(new VapiService().placeCall("4155550101", "Biz", cfg, "org_1", undefined as never, { kind: "demo", attempt: 0 }), "NO_CONSENT");
    await refused(dial("(415) 555-0101", ""), "NO_CONSENT");
    expect(m.prisma.lead.findFirst).not.toHaveBeenCalled();
  });

  it("refuses a number that isn't the lead's", async () => {
    await refused(dial("(415) 555-0199"), "NO_CONSENT");
  });

  it("refuses a number on the organisation's own list", async () => {
    m.prisma.dNCEntry.findFirst.mockResolvedValue({ source: "manual" });
    await expect(dial()).rejects.toMatchObject({ name: "DNCBlockedError" });
    expect(m.createCall).not.toHaveBeenCalled();
  });

  it("refuses when another lead with the same number has opted out", async () => {
    m.prisma.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) =>
      sql.join("?").includes('"doNotCall"') ? [{ id: "lead_2" }] : []
    );
    await expect(dial()).rejects.toMatchObject({ name: "DNCBlockedError", source: "lead_do_not_call" });
    expect(m.createCall).not.toHaveBeenCalled();
  });

  it.each(["(415) 555-0101", "415.555.0101", "1-415-555-0101", "+1 415 555 0101"])(
    "looks for opt-outs by the ten digits, in the organisation only: %s",
    async (typed) => {
      await dial(typed);
      expect(m.prisma.$queryRaw.mock.calls.length).toBeGreaterThan(0);
      for (const [, org, digits] of m.prisma.$queryRaw.mock.calls) {
        expect([org, digits]).toEqual(["org_1", "4155550101"]);
      }
    }
  );

  it("does not dial when the opt-out lookup fails", async () => {
    m.prisma.$queryRaw.mockRejectedValue(new Error("db down"));
    await expect(dial()).rejects.toThrow();
    expect(m.createCall).not.toHaveBeenCalled();
  });

  it("looks the number up on the platform list in E.164", async () => {
    m.prisma.dncEntry.findMany.mockResolvedValue([
      { phoneE164: "+14155550101", source: "call_hard_stop:stop_calling" },
    ]);
    await expect(dial()).rejects.toMatchObject({ name: "DNCBlockedError" });
    expect(m.createCall).not.toHaveBeenCalled();
  });
});

const CONTROL = "https://ws.vapi.ai/v1/control";

describe("a spoken opt-out", () => {
  const sayStop = async (phone: string) => {
    m.prisma.callLog.findUnique.mockResolvedValue({
      id: "log_1",
      lead: { id: "lead_1", phone, organizationId: "org_1" },
    });
    m.prisma.callSignal.create.mockResolvedValue({});
    m.prisma.lead.update.mockResolvedValue({});
    return handleTranscriptTurn({ vapiCallId: "v1", role: "user", text: "Please stop calling me", controlUrl: CONTROL });
  };

  it.each(["(415) 555-0101", "4155550101", "1-415-555-0101", "+14155550101"])(
    "is saved in the format the check looks up: %s",
    async (typed) => {
      await expect(sayStop(typed)).resolves.toMatchObject({ ended: true });
      const saved = m.prisma.dncEntry.upsert.mock.calls[0][0];
      expect(saved.where).toEqual({ phoneE164: "+14155550101" });
      expect(saved.create.phoneE164).toBe("+14155550101");

      await dial("415-555-0101");
      expect(JSON.stringify(m.prisma.dncEntry.findMany.mock.calls[0][0].where)).toContain('"+14155550101"');
    }
  );

  it("marks the lead", async () => {
    await sayStop("4155550101");
    expect(m.prisma.lead.update.mock.calls[0][0]).toMatchObject({
      where: { id: "lead_1" },
      data: { doNotCall: true, status: "DO_NOT_CALL" },
    });
  });

  it("is saved before the call is ended or a signal is stored", async () => {
    await sayStop("4155550101");
    const first = (f: { mock: { invocationCallOrder: number[] } }) => f.mock.invocationCallOrder[0];
    expect(first(m.prisma.dncEntry.upsert)).toBeLessThan(first(m.prisma.callSignal.create));
    expect(first(m.prisma.lead.update)).toBeLessThan(first(m.endCall));
    expect(first(m.endCall)).toBeLessThan(first(m.prisma.callSignal.create));
  });

  it("still marks the lead when the list can't be written", async () => {
    m.prisma.dncEntry.upsert.mockRejectedValueOnce(new Error("db down"));
    await sayStop("4155550101");
    expect(m.prisma.lead.update).toHaveBeenCalledOnce();
  });

  it("makes an expired entry block again", async () => {
    await sayStop("4155550101");
    expect(m.prisma.dncEntry.upsert.mock.calls[0][0].update).toEqual({ expiresAt: null });
  });
});

// CAL-097: what a spoken opt-out saves, and as whose.
describe("the entries of a spoken opt-out", () => {
  type Entry = { source: string; addedAt: Date; expiresAt: Date | null };
  const list = new Map<string, Entry>();
  const OLD = new Date("2026-01-01T00:00:00.000Z");

  beforeEach(() => {
    list.clear();
    m.prisma.callSignal.create.mockResolvedValue({});
    m.prisma.lead.update.mockResolvedValue({});
    m.prisma.dncEntry.upsert.mockImplementation(async ({ where, create, update }) => {
      const row = list.get(where.phoneE164);
      if (row) Object.assign(row, update);
      else list.set(where.phoneE164, { addedAt: new Date(), expiresAt: null, ...create });
    });
    m.prisma.dncEntry.updateMany.mockImplementation(async ({ where, data }) => {
      const row = list.get(where.phoneE164);
      if (row && !row.source.startsWith(where.NOT.source.startsWith)) Object.assign(row, data);
    });
  });

  const say = (words: string, leadPhone: string | null, eventPhone?: string) => {
    m.prisma.callLog.findUnique.mockResolvedValue({
      id: "log_1",
      lead: { id: "lead_1", phone: leadPhone, organizationId: "org_1" },
    });
    return handleTranscriptTurn({ vapiCallId: "v1", role: "user", text: words, eventPhone, controlUrl: CONTROL });
  };

  it.each([
    ["C'est trop cher pour nous", "price"],
    ["We already have a vendor", "incumbent_vendor"],
  ])("logs an objection, and goes on: %s (CAL-271)", async (words, label) => {
    m.prisma.callSignal.create.mockClear();
    await expect(say(words, "4155550101")).resolves.toMatchObject({ ended: false, signals: 1 });
    expect(m.prisma.callSignal.create.mock.calls[0][0].data).toMatchObject({ kind: "OBJECTION", label, action: "logged_only" });
    expect(list.size).toBe(0);
  });

  it.each(["Are you a robot?", "Are you AI?", "are you a machine", "This is a robot, right?", "Is that a fake voice?"])(
    "is a question for the AI, not an opt-out: %s (CAL-296)",
    async (words) => {
      await expect(say(words, "4155550101")).resolves.toMatchObject({ ended: false });
      expect(list.size).toBe(0);
    },
  );

  it("still ends the call when a question comes with a request to stop (CAL-296)", async () => {
    await expect(say("Are you a robot? Stop calling me", "4155550101")).resolves.toMatchObject({ ended: true });
    expect(list.get("+14155550101")).toMatchObject({ source: "call_hard_stop:stop_calling" });
  });

  it("replaces another source and its date, and ends its expiry", async () => {
    list.set("+14155550101", { source: "ftc", addedAt: OLD, expiresAt: OLD });
    await say("Please stop calling me", "4155550101");
    const row = list.get("+14155550101")!;
    expect(row).toMatchObject({ source: "call_hard_stop:stop_calling", expiresAt: null });
    expect(row.addedAt.getTime()).toBeGreaterThan(OLD.getTime());
  });

  it("keeps the first spoken opt-out's source and date", async () => {
    list.set("+14155550101", { source: "call_hard_stop:hostile", addedAt: OLD, expiresAt: null });
    await say("Please stop calling me", "4155550101");
    expect(list.get("+14155550101")).toEqual({ source: "call_hard_stop:hostile", addedAt: OLD, expiresAt: null });
  });

  it("still blocks, and warns once without the number, if the source can't be saved", async () => {
    list.set("+14155550101", { source: "ftc", addedAt: OLD, expiresAt: OLD });
    m.prisma.dncEntry.updateMany.mockRejectedValueOnce(new Error("Invalid phoneE164: +14155550101"));
    const { logger } = await import("@callora/shared");
    await say("Please stop calling me", "4155550101", "+14155550101");
    expect(list.get("+14155550101")).toMatchObject({ source: "ftc", expiresAt: null });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain("4155550101");
    expect(m.prisma.lead.update).toHaveBeenCalledOnce();
  });

  it("saves the event's number and the lead's, if they differ", async () => {
    await say("Please stop calling me", "415-555-0199", "+14155550101");
    expect([...list.keys()].sort()).toEqual(["+14155550101", "+14155550199"]);
  });

  it("saves them once if they are the same number", async () => {
    await say("Please stop calling me", "(415) 555-0101", "+14155550101");
    expect([...list.keys()]).toEqual(["+14155550101"]);
  });

  it.each([null, "020 7946 0958", "ask for Bob"])(
    "is saved when the lead's number can't be read: %s",
    async (leadPhone) => {
      await say("Please stop calling me", leadPhone, "+442079460958");
      expect([...list.keys()]).toEqual(["+442079460958"]);
    }
  );

  it("saves an event number it can't read as it is, and one it reads differently in both forms", async () => {
    await say("Please stop calling me", null, "+1415555");
    expect([...list.keys()]).toEqual([]); // fewer than 8 digits
    await say("Please stop calling me", null, "+141555501015");
    expect([...list.keys()]).toEqual(["+141555501015"]);
    list.clear();
    await say("Please stop calling me", null, "+4402079460958");
    expect([...list.keys()].sort()).toEqual(["+4402079460958", "+442079460958"]);
  });

  it("saves the second number when the first can't be written", async () => {
    m.prisma.dncEntry.upsert.mockRejectedValueOnce(new Error("db down"));
    await say("Please stop calling me", "4155550199", "+14155550101");
    expect([...list.keys()]).toEqual(["+14155550199"]);
  });
});
