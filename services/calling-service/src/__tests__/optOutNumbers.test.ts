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
  meterAndCharge: vi.fn(),
}));

vi.mock("@callora/shared", () => ({
  prisma: m.prisma,
  meterAndCharge: m.meterAndCharge,
  isOrgClosed: async () => false,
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
  getCall: vi.fn(),
}));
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
  m.prisma.lead.findFirst.mockResolvedValue({ id: "lead_1", consentGiven: true, doNotCall: false });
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
    m.prisma.lead.findFirst.mockResolvedValue({ id: "lead_1", consentGiven: false, doNotCall: false });
    await refused(dial(), "NO_CONSENT");
  });

  it("refuses when the lead can't be found", async () => {
    m.prisma.lead.findFirst.mockResolvedValue(null);
    await refused(dial(), "NO_CONSENT");
  });

  it("refuses when another lead with the same number has opted out", async () => {
    m.prisma.$queryRaw.mockResolvedValue([{ id: "lead_2" }]);
    await refused(dial(), "DO_NOT_CALL");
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
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    try {
      return await handleTranscriptTurn({ vapiCallId: "v1", role: "user", text: "Please stop calling me" });
    } finally {
      vi.unstubAllGlobals();
    }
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

  it("makes an expired entry block again", async () => {
    await sayStop("4155550101");
    expect(m.prisma.dncEntry.upsert.mock.calls[0][0].update).toEqual({ expiresAt: null });
  });
});
