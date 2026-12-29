import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => {
  const prisma = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    organization: { findUnique: vi.fn() },
    usageRecord: { aggregate: vi.fn() },
    subscription: { findUnique: vi.fn(async () => null) },
    callLogUpsert: vi.fn(async () => ({ id: "log_1" })),
    lead: { findFirst: vi.fn() },
    orgVapiNumber: { findUnique: vi.fn() },
    dNCEntry: { findFirst: vi.fn().mockResolvedValue(null) },
    dncEntry: { findMany: vi.fn().mockResolvedValue([]) },
    // Wave F4 local-presence rotation: no local number → falls through to org/pool number.
    localPresenceNumber: {
      findFirst: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue(undefined),
    },
  };
  // The claim's transaction: the same mocks, plus the call log it writes.
  const $transaction = async (fn: (tx: unknown) => unknown) =>
    fn({ ...prisma, callLog: { upsert: prisma.callLogUpsert } });
  return {
    prisma: { ...prisma, $transaction },
    meterAndCharge: vi.fn().mockResolvedValue(undefined),
    complianceCheck: vi.fn().mockResolvedValue({ allowed: true }),
    pickPoolNumber: vi.fn().mockResolvedValue({
      vapiPhoneNumberId: "ph_pool",
      e164: "+14155551111",
    }),
    createCall: vi.fn().mockResolvedValue({ id: "vapi_call_123" }),
  };
});

vi.mock("@callora/shared", async () => ({
  ...(await (await import("./helpers/realPhone")).realPhone()),
  prisma: mocks.prisma,
  reserveSpend: async () => undefined,
  refusalAnswer: () => null,
  meterAndCharge: mocks.meterAndCharge,
  claimStep: async () => "attempt-1",
  chargeInTx: async () => undefined,
  markAccepted: async () => true,
  markUnknown: async () => true,
  releaseStep: async () => true,
  isOrgClosed: async () => false,
  isOrgBlocked: async () => false,
  QuotaExceededError: class QuotaExceededError extends Error {
    name = "QuotaExceededError";
  },
  timeVendorCall: async (...args: any[]) => {
    const fn = args[args.length - 1];
    return typeof fn === "function" ? fn() : undefined;
  },
  logger: {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  },
  setCircuitBreakerState: () => undefined,
  scrubBrandStrings: (s: string) => s,
}));

vi.mock("../compliance/index.js", () => ({
  complianceCheck: mocks.complianceCheck,
  injectConsentDisclosure: vi.fn(),
  recordingRetentionDays: vi.fn(),
  classifyNumber: vi.fn(),
}));
vi.mock("../compliance/consent.js", () => ({
  ConsentRequiredError: class ConsentRequiredError extends Error {
    name = "ConsentRequiredError";
  },
}));
vi.mock("../services/vapiClient.js", () => ({
  createCall: mocks.createCall,
  assertVapiReady: async () => undefined,
  getCall: vi.fn(),
  purchaseNumber: vi.fn(),
  releaseNumber: vi.fn(),
}));
vi.mock("../services/numberProvisioner.js", () => ({
  pickPoolNumber: mocks.pickPoolNumber,
  // Default mode is now "vapi-managed" (no pool fallback); these tests exercise the pool path.
  getProvisioningMode: () => "pool",
}));

import { VapiService, TrialCallCapExceededError } from "../services/vapi.js";

const orgConfig = {
  aiCallerName: "Bot",
  aiCallerCompany: "Acme",
  aiCallerPhone: "+14155550000",
  aiSystemPrompt: "Be helpful.",
};

const dial = (svc: VapiService, organizationId: string) =>
  svc.placeCall("+14155552222", "Biz", orgConfig, organizationId, "lead_1", { kind: "demo", attempt: 0 });

beforeEach(() => {
  mocks.prisma.organization.findUnique.mockReset();
  mocks.prisma.usageRecord.aggregate.mockReset();
  mocks.prisma.lead.findFirst.mockReset();
  mocks.prisma.orgVapiNumber.findUnique.mockReset();
  mocks.prisma.lead.findFirst.mockResolvedValue({
    id: "lead_1",
    phone: "+14155552222",
    consentGiven: true,
    doNotCall: false,
  });
  mocks.prisma.orgVapiNumber.findUnique.mockResolvedValue(null);
  mocks.createCall.mockClear();
  process.env.DNC_HASH_PEPPER = "test-pepper";
  mocks.prisma.dNCEntry.findFirst.mockResolvedValue(null);
});

const used = (callsMade: number | null) =>
  mocks.prisma.usageRecord.aggregate.mockResolvedValue({ _sum: { callsMade, leadsScraped: null } });
const status = (value: string) => mocks.prisma.organization.findUnique.mockResolvedValue({ status: value });

describe("trial-org call cap", () => {
  it.each([25, 26])("blocks a trial that has used %i calls", async (n) => {
    status("TRIAL");
    used(n);
    await expect(dial(new VapiService(), "org_trial")).rejects.toBeInstanceOf(TrialCallCapExceededError);
    expect(mocks.createCall).not.toHaveBeenCalled();
    // Every month, and only this organisation's.
    expect(mocks.prisma.usageRecord.aggregate.mock.calls[0][0].where).toEqual({ organizationId: "org_trial" });
  });

  it.each([null, 5, 24])("allows a trial that has used %s calls", async (n) => {
    status("TRIAL");
    used(n);
    expect((await dial(new VapiService(), "org_trial2")).vapiCallId).toBe("vapi_call_123");
    expect(mocks.createCall.mock.calls[0][0]).toMatchObject({ maxDurationSeconds: 120 });
  });

  it("doesn't limit anyone else", async () => {
    status("ACTIVE");
    used(9999);
    expect((await dial(new VapiService(), "org_paid")).vapiCallId).toBe("vapi_call_123");
    expect(mocks.createCall.mock.calls[0][0].maxDurationSeconds).toBe(300);
  });

  it("a practice call is refused too once the calls are used", async () => {
    mocks.prisma.organization.findUnique.mockResolvedValue({ status: "TRIAL", sandboxMode: true });
    used(25);
    await expect(dial(new VapiService(), "org_trial")).rejects.toBeInstanceOf(TrialCallCapExceededError);
  });
});
