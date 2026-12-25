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
    dncEntry: { findUnique: vi.fn(), upsert: vi.fn() },
    callSignal: { create: vi.fn() },
    $queryRaw: vi.fn(),
  },
  createCall: vi.fn(),
  endCall: vi.fn(),
  meterAndCharge: vi.fn(),
}));

vi.mock("@callora/shared", () => ({
  prisma: m.prisma,
  meterAndCharge: m.meterAndCharge,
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
  new VapiService().initiateCall(phone, "Biz", cfg, "org_1", leadId);

beforeEach(() => {
  vi.clearAllMocks();
  process.env.DNC_HASH_PEPPER = "test-pepper";
  m.prisma.organization.findUnique.mockResolvedValue({ status: "ACTIVE", sandboxMode: false });
  m.prisma.orgVapiNumber.findUnique.mockResolvedValue(null);
  m.prisma.localPresenceNumber.findFirst.mockResolvedValue(null);
  m.prisma.dNCEntry.findFirst.mockResolvedValue(null);
  m.prisma.dncEntry.findUnique.mockResolvedValue(null);
  m.prisma.$queryRaw.mockResolvedValue([]);
  m.prisma.lead.findFirst.mockResolvedValue({ id: "lead_1", phone: "4155550101", consentGiven: true, doNotCall: false });
  m.createCall.mockResolvedValue({ id: "vapi_1" });
});

const refused = async (p: Promise<unknown>, reason: string) => {
  await expect(p).rejects.toMatchObject({ name: "ConsentRequiredError", reason });
  expect(m.createCall).not.toHaveBeenCalled();
  expect(m.meterAndCharge).not.toHaveBeenCalled();
};

describe("consent and opt-out before a call", () => {
  it("control: dials a lead with consent and no opt-out", async () => {
    await expect(dial()).resolves.toEqual({ vapiCallId: "vapi_1" });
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
    await refused(new VapiService().initiateCall("4155550101", "Biz", cfg, "org_1", undefined as never), "NO_CONSENT");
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
    m.prisma.$queryRaw.mockResolvedValue([{ id: "lead_2" }]);
    await expect(dial()).rejects.toMatchObject({ name: "DNCBlockedError", source: "lead_do_not_call" });
    expect(m.createCall).not.toHaveBeenCalled();
  });

  it.each(["(415) 555-0101", "415.555.0101", "1-415-555-0101", "+1 415 555 0101"])(
    "looks for opt-outs with and without the leading 1: %s",
    async (typed) => {
      await dial(typed);
      const [, org, numbers] = m.prisma.$queryRaw.mock.calls[0];
      expect(org).toBe("org_1");
      expect(numbers).toEqual(["14155550101", "4155550101"]);
    }
  );

  it("does not dial when the opt-out lookup fails", async () => {
    m.prisma.$queryRaw.mockRejectedValue(new Error("db down"));
    await expect(dial()).rejects.toThrow();
    expect(m.createCall).not.toHaveBeenCalled();
  });

  it("looks the number up on the platform list in E.164", async () => {
    m.prisma.dncEntry.findUnique.mockImplementation(async (q: { where: { phoneE164: string } }) =>
      q.where.phoneE164 === "+14155550101"
        ? { source: "call_hard_stop:stop_calling", expiresAt: null }
        : null
    );
    await expect(dial()).rejects.toMatchObject({ name: "DNCBlockedError" });
    expect(m.createCall).not.toHaveBeenCalled();
  });
});

describe("a spoken opt-out", () => {
  const sayStop = async (phone: string) => {
    m.prisma.callLog.findUnique.mockResolvedValue({
      id: "log_1",
      lead: { id: "lead_1", phone, organizationId: "org_1" },
    });
    m.prisma.callSignal.create.mockResolvedValue({});
    m.prisma.lead.update.mockResolvedValue({});
    return handleTranscriptTurn({ vapiCallId: "v1", role: "user", text: "Please stop calling me" });
  };

  it.each(["(415) 555-0101", "4155550101", "1-415-555-0101", "+14155550101"])(
    "is saved in the format the check looks up: %s",
    async (typed) => {
      await expect(sayStop(typed)).resolves.toMatchObject({ ended: true });
      const saved = m.prisma.dncEntry.upsert.mock.calls[0][0];
      expect(saved.where).toEqual({ phoneE164: "+14155550101" });
      expect(saved.create.phoneE164).toBe("+14155550101");

      await dial("415-555-0101");
      expect(m.prisma.dncEntry.findUnique.mock.calls[0][0].where).toEqual(saved.where);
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
