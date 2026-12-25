import {
  isOrgBlocked,
  isOrgClosed,
  meterAndCharge,
  prisma,
  QuotaExceededError,
  ConsentRequiredError,
  DNCBlockedError,
  logger,
} from "@callora/shared";
import crypto from "node:crypto";
import { assertVapiReady, createCall, getCall, VapiCallError } from "./vapiClient.js";
import { claimCall, settleAccepted, settleReleased, settleUnknown, type CallClaim, type CallTarget } from "./callClaim.js";
import { pickPoolNumber, getProvisioningMode } from "./numberProvisioner.js";
import { complianceCheck } from "../compliance/index.js";
import { VAPI_TOOLS } from "./callTools.js";

// --------------------------------------------------------------------------
// Brand scrub — keep in sync with backend/src/services/provisioning/brandScrub.
// --------------------------------------------------------------------------
const SCRUB_PATTERNS: ReadonlyArray<{ p: RegExp; r: string }> = [
  { p: /\bgoogle\s*places\b/gi, r: "the lead engine" },
  { p: /\belevenlabs\b/gi, r: "the dialer" },
  { p: /\b11labs\b/gi, r: "the dialer" },
  { p: /\bdeepgram\b/gi, r: "the dialer" },
  { p: /\btwilio\b/gi, r: "the dialer" },
  { p: /\bvapi\b/gi, r: "the dialer" },
  { p: /\bbland\b/gi, r: "the dialer" },
  { p: /\bgemini\b/gi, r: "the lead engine" },
  { p: /\bresend\b/gi, r: "the email service" },
];
function scrubBrandStrings(input: string): string {
  if (!input) return input;
  let out = input;
  for (const { p, r } of SCRUB_PATTERNS) out = out.replace(p, r);
  out = out.replace(/(\bthe\s+dialer)(\s+the\s+dialer)+\b/gi, "$1");
  out = out.replace(
    /(\bthe\s+lead\s+engine)(\s+the\s+lead\s+engine)+\b/gi,
    "$1"
  );
  return out;
}

const TRIAL_CALL_CAP = Number(process.env.TRIAL_CALL_CAP ?? "20");

function normalizeE164(raw: string): string {
  if (!raw) return "";
  let p = raw.replace(/[^0-9+]/g, "");
  if (p.startsWith("+")) return p;
  if (p.length === 10) return "+1" + p;
  if (p.length === 11 && p.startsWith("1")) return "+" + p;
  return p;
}
function hashPhone(e164: string): string {
  const pepper = process.env.DNC_HASH_PEPPER;
  if (!pepper) throw new Error("DNC_HASH_PEPPER is not set");
  return crypto.createHash("sha256").update(`${pepper}|${e164}`).digest("hex");
}
async function isOnDNC(phone: string, orgId: string) {
  const e164 = normalizeE164(phone);
  if (!e164) return { onDnc: false as const };
  const phoneHash = hashPhone(e164);
  const row = await prisma.dNCEntry.findFirst({
    where: { phoneHash, OR: [{ organizationId: orgId }, { organizationId: null }] },
    orderBy: { createdAt: "desc" },
  });
  if (!row) return { onDnc: false as const };
  return { onDnc: true as const, source: row.source };
}

export interface CostBreakdown {
  transport?: number;
  stt?: number;
  llm?: number;
  tts?: number;
  vapi?: number;
  total?: number;
}

export interface CallResult {
  status: "COMPLETED" | "NO_ANSWER" | "VOICEMAIL" | "FAILED" | "IN_PROGRESS";
  durationSeconds: number;
  transcript?: string;
  summary?: string;
  vapiCallId?: string;
  cost?: number;
  costBreakdown?: CostBreakdown;
}

export interface VapiOrgConfig {
  aiCallerName: string;
  aiCallerCompany: string;
  aiCallerPhone: string;
  aiSystemPrompt?: string | null;
}

export class TrialCallCapExceededError extends Error {
  readonly name = "TrialCallCapExceededError";
  readonly cap: number;
  constructor(cap: number) {
    super(`Trial call cap of ${cap} reached. Upgrade to a paid plan to continue.`);
    this.cap = cap;
  }
}

export class NoAvailableNumberError extends Error {
  readonly name = "NoAvailableNumberError";
  constructor(msg: string) {
    super(msg);
  }
}

export class NumberNotProvisionedError extends Error {
  readonly name = "NumberNotProvisionedError";
  constructor(msg: string = "Phone number is being prepared, please try again in a moment") {
    super(msg);
  }
}

/**
 * Build the system prompt sent to Vapi/OpenAI. Refuses to dial if the org
 * never set its prompt (would otherwise leak someone else's branding).
 */
export function buildSystemPrompt(orgConfig: VapiOrgConfig): string {
  if (!orgConfig.aiSystemPrompt || orgConfig.aiSystemPrompt.trim().length === 0) {
    throw new Error(
      "AI system prompt is not configured for this organization. " +
        "Please set it under Settings before starting a campaign."
    );
  }
  return orgConfig.aiSystemPrompt;
}

function formatPhone(businessPhone: string): string {
  let formattedPhone = businessPhone.replace(/[^0-9+]/g, "");
  if (!formattedPhone.startsWith("+")) {
    if (formattedPhone.length === 10) {
      formattedPhone = "+1" + formattedPhone;
    } else if (formattedPhone.length === 11 && formattedPhone.startsWith("1")) {
      formattedPhone = "+" + formattedPhone;
    }
  }
  return formattedPhone;
}

/**
 * Resolve which Vapi phoneNumberId to use for a given org:
 *   - if the org has an ACTIVE OrgVapiNumber → that
 *   - else (trial / no provisioning yet) → pick a POOL number with
 *     best-effort area-code match against the lead's number
 *   - if neither available → NoAvailableNumberError
 */
async function resolveOutboundNumberId(
  organizationId: string,
  leadPhoneE164: string
): Promise<{ phoneNumberId: string; isPool: boolean }> {
  // Wave F4 — local-presence rotation. If the org has any ACTIVE
  // LocalPresenceNumber matching the lead's area code, prefer it over
  // the org's primary number. Pickup rates rise sharply when the caller
  // ID shares the prospect's area code.
  const digits = leadPhoneE164.replace(/[^0-9]/g, "");
  const leadAreaCode = digits.length === 11 ? digits.slice(1, 4) : digits.slice(0, 3);
  if (leadAreaCode && leadAreaCode.length === 3) {
    const local = await prisma.localPresenceNumber.findFirst({
      where: { organizationId, status: "ACTIVE", areaCode: leadAreaCode },
      orderBy: { lastUsedAt: "asc" }, // round-robin within the same area code
    });
    if (local) {
      // Best-effort bump of usage stats so the rotator can track load.
      prisma.localPresenceNumber
        .update({
          where: { id: local.id },
          data: { lastUsedAt: new Date(), callsLast30d: { increment: 1 } },
        })
        .catch(() => {});
      return { phoneNumberId: local.vapiPhoneNumberId, isPool: false };
    }
  }

  const own = await prisma.orgVapiNumber.findUnique({
    where: { organizationId },
  });
  if (own && own.status === "ACTIVE") {
    return { phoneNumberId: own.vapiPhoneNumberId, isPool: false };
  }

  const mode = getProvisioningMode();
  if (mode !== "pool") {
    // Vapi-managed / BYO: org-owned number is mandatory. No pool fallback.
    throw new NumberNotProvisionedError();
  }

  // Pool mode (legacy): reuse the leadAreaCode computed above.
  const pool = await pickPoolNumber(leadAreaCode || undefined);
  if (!pool) {
    throw new NoAvailableNumberError(
      "No outbound number available for this organization."
    );
  }
  return { phoneNumberId: pool.vapiPhoneNumberId, isPool: true };
}

/**
 * Trial-org call cap. Counts CallLog rows scoped via Lead → Organization, and
 * the calls that may have been made but have no log yet (CAL-081).
 */
async function assertWithinTrialCap(organizationId: string): Promise<void> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { status: true },
  });
  if (!org) return;
  if (org.status !== "TRIAL") return;

  const used = await prisma.callLog.count({
    where: { lead: { organizationId } },
  });
  const unlogged = await prisma.contactAttempt.count({
    where: { organizationId, channel: "CALL", state: { in: ["CLAIMED", "UNKNOWN"] } },
  });
  if (used + unlogged >= TRIAL_CALL_CAP) {
    throw new TrialCallCapExceededError(TRIAL_CALL_CAP);
  }
}

/**
 * True if any lead of the organisation with this number has opted out, however
 * the number was typed and even if that lead was deleted since (CAL-093).
 */
async function hasOptedOut(e164: string, organizationId: string): Promise<boolean> {
  const digits = e164.replace(/\D/g, "");
  if (!digits) return false; // refused later as an invalid number
  // A North American number may have been typed without its leading 1.
  const typed = digits.length === 11 && digits.startsWith("1") ? [digits, digits.slice(1)] : [digits];
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Lead"
    WHERE "organizationId" = ${organizationId}
      AND "doNotCall"
      AND regexp_replace("phone", '[^0-9]', '', 'g') = ANY(${typed})
    LIMIT 1`;
  return rows.length > 0;
}

/**
 * Pre-flight: compliance + TCPA + DNC + trial cap. Throws on block.
 * Returns the normalized E.164 number.
 */
async function preflight(
  businessPhone: string,
  organizationId: string,
  leadId: string
): Promise<string> {
  const formattedPhone = formatPhone(businessPhone);

  // The lead being called decides on consent, never another one that happens to
  // have the same number (CAL-089).
  // Prisma ignores an undefined filter, so a missing id must never reach it.
  if (!leadId) throw new ConsentRequiredError("NO_CONSENT");
  const lead = await prisma.lead.findFirst({
    where: { id: leadId, organizationId },
    select: { id: true, phone: true, consentGiven: true, doNotCall: true },
  });
  // Consent holds only for that lead's own number.
  if (!lead || formatPhone(lead.phone ?? "") !== formattedPhone) throw new ConsentRequiredError("NO_CONSENT", leadId);
  if (lead.doNotCall || (await hasOptedOut(formattedPhone, organizationId))) {
    throw new ConsentRequiredError("DO_NOT_CALL", lead.id);
  }
  if (!lead.consentGiven) throw new ConsentRequiredError("NO_CONSENT", lead.id);
  const dnc = await isOnDNC(formattedPhone, organizationId);
  if (dnc.onDnc) throw new DNCBlockedError(dnc.source, lead.id);

  // Compliance hook (Agent 2D will fill in).
  const compliance = await complianceCheck(formattedPhone, organizationId);
  if (!compliance.allowed) {
    throw new DNCBlockedError(
      compliance.code ?? compliance.reason ?? "compliance_block",
      lead.id
    );
  }

  await assertWithinTrialCap(organizationId);

  return formattedPhone;
}

type Dial =
  | { sandbox: true; phone: string }
  | { sandbox: false; phone: string; phoneNumberId: string; systemPrompt: string };

/** Every check a dial must pass, read now. Nothing is claimed or charged here. */
async function prepareDial(
  businessPhone: string,
  orgConfig: VapiOrgConfig,
  organizationId: string,
  leadId: string
): Promise<Dial> {
  if (!organizationId) {
    throw new Error(scrubBrandStrings("organizationId is required to place a call"));
  }
  // Refused as the meter would refuse it, but here so that nothing else is
  // read or written for a blocked organisation (CAL-070, CAL-124).
  if (await isOrgBlocked(organizationId)) {
    throw new QuotaExceededError("VAPI_CALL", 0, 0, 1, true);
  }
  const systemPrompt = buildSystemPrompt(orgConfig);
  const phone = await preflight(businessPhone, organizationId, leadId);

  // Wave O2 — sandbox mode: no real Vapi dial, no metered usage. A synthetic
  // vapiCallId keeps the rest of the call-state pipeline identical.
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { sandboxMode: true },
  });
  if (org?.sandboxMode) return { sandbox: true, phone };

  const { phoneNumberId } = await resolveOutboundNumberId(organizationId, phone);
  return { sandbox: false, phone, phoneNumberId, systemPrompt };
}

function callRequest(dial: Extract<Dial, { sandbox: false }>, businessName: string) {
  return {
    phoneNumberId: dial.phoneNumberId,
    toNumber: dial.phone,
    customerName: businessName,
    firstMessage: `Hi, is this from ${businessName}?`,
    systemPrompt: dial.systemPrompt,
    // Wave F2 — give the AI calendar/pricing/email/escalate/log_fact tools
    // so it can transact mid-call instead of just running a script.
    tools: VAPI_TOOLS,
  };
}

function sandboxCallId(organizationId: string): string {
  const fakeId = `sandbox_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  logger.info({ orgId: organizationId, fakeId }, "[vapi] sandbox dial");
  return fakeId;
}

/** A fake "end-of-call" ~30s later, so the observed flow looks real. */
function scheduleSandboxEndOfCall(fakeId: string, organizationId: string): void {
  setTimeout(() => {
    simulateSandboxEndOfCall(fakeId, organizationId).catch((err) =>
      logger.warn({ err: (err as Error).message }, "[vapi] sandbox simulator failed"),
    );
  }, 30_000);
}

/** Records what a failed request means, and returns the error to throw. */
async function settleFailure(claim: CallClaim, err: unknown): Promise<VapiCallError> {
  // Anything we don't recognise may have reached Vapi.
  const failure = err instanceof VapiCallError ? err : new VapiCallError("unknown", err);
  try {
    if (failure.outcome === "unknown") await settleUnknown(claim);
    else await settleReleased(claim, failure.outcome === "rejected");
    return failure;
  } catch (settleErr: unknown) {
    // The claim stays, and the sweep turns it into unknown.
    logger.error({ code: (settleErr as { code?: unknown }).code }, "[vapi] could not record a failed call");
    return new VapiCallError("unknown", err);
  }
}

/**
 * Service object for placing/observing Vapi calls. No constructor args —
 * the platform Vapi key is resolved lazily inside vapiClient.
 */
export class VapiService {
  /**
   * The demo call only: no claim, so a second click is a second call. Every
   * other call goes through `placeCall`.
   */
  async initiateCall(
    businessPhone: string,
    businessName: string,
    orgConfig: VapiOrgConfig,
    organizationId: string,
    leadId: string
  ): Promise<{ vapiCallId: string }> {
    const dial = await prepareDial(businessPhone, orgConfig, organizationId, leadId);
    if (dial.sandbox) {
      const vapiCallId = sandboxCallId(organizationId);
      scheduleSandboxEndOfCall(vapiCallId, organizationId);
      return { vapiCallId };
    }
    await assertVapiReady();

    // Charge BEFORE dialing so a quota-exhausted org doesn't burn a call.
    await meterAndCharge(organizationId, "VAPI_CALL", 1);

    const { id } = await createCall(callRequest(dial, businessName));
    return { vapiCallId: id };
  }

  /**
   * Claim, then dial (CAL-081). Everything that can refuse runs before the
   * claim; the claim takes the usage unit; then Vapi is asked and the answer
   * recorded. Returns once the call log exists.
   *
   * Throws `CallClaimRefused`, or `VapiCallError` whose `outcome` has been
   * recorded already.
   */
  async placeCall(
    businessPhone: string,
    businessName: string,
    orgConfig: VapiOrgConfig,
    organizationId: string,
    leadId: string,
    target: CallTarget
  ): Promise<{ vapiCallId: string; callLogId: string }> {
    const dial = await prepareDial(businessPhone, orgConfig, organizationId, leadId);
    // A unit must not be taken for a call that can't be tried.
    if (!dial.sandbox) await assertVapiReady();

    const claim = await claimCall({
      organizationId,
      leadId,
      destination: dial.phone,
      units: dial.sandbox ? 0 : 1,
      target,
    });

    if (dial.sandbox) {
      const vapiCallId = sandboxCallId(organizationId);
      const callLogId = await settleAccepted(claim, vapiCallId);
      scheduleSandboxEndOfCall(vapiCallId, organizationId);
      return { vapiCallId, callLogId };
    }

    let vapiCallId: string;
    try {
      ({ id: vapiCallId } = await createCall({ ...callRequest(dial, businessName), name: claim.id }));
    } catch (err: unknown) {
      throw await settleFailure(claim, err);
    }
    return { vapiCallId, callLogId: await settleAccepted(claim, vapiCallId) };
  }

  /**
   * Fetch a single Vapi call by id and translate its status into CallResult.
   */
  async fetchCallStatus(callId: string): Promise<CallResult> {
    // Vapi doesn't know sandbox calls. Asking for one fails, and enough failures
    // open the circuit breaker that every organisation's calls share (CAL-093).
    if (callId.startsWith("sandbox_")) {
      const row = await prisma.callLog.findUnique({
        where: { vapiCallId: callId },
        select: { status: true, duration: true, transcript: true, summary: true },
      });
      if (!row || row.status === "IN_PROGRESS") {
        return { status: "IN_PROGRESS", durationSeconds: 0, vapiCallId: callId };
      }
      return {
        status: "COMPLETED",
        durationSeconds: row.duration,
        transcript: row.transcript ?? undefined,
        summary: row.summary ?? undefined,
        vapiCallId: callId,
        cost: 0,
      };
    }
    const call = await getCall(callId);

    if (call.status !== "ended") {
      return {
        status: "IN_PROGRESS",
        durationSeconds: 0,
        vapiCallId: callId,
      };
    }

    const reason = call.endedReason;
    let status: CallResult["status"] = "COMPLETED";
    if (reason === "customer-did-not-answer" || reason === "ring-timeout") {
      status = "NO_ANSWER";
    } else if (reason === "voicemail") {
      status = "VOICEMAIL";
    }

    const transcript = call.transcript || call.artifact?.transcript || null;
    const summary = call.analysis?.summary || null;

    return {
      status,
      durationSeconds: call.durationSeconds || 0,
      transcript: transcript
        ? typeof transcript === "string"
          ? transcript
          : JSON.stringify(transcript)
        : undefined,
      summary: summary || undefined,
      vapiCallId: callId,
      cost: call.cost ?? undefined,
      costBreakdown: call.costBreakdown ?? undefined,
    };
  }

  async makeCall(
    businessPhone: string,
    businessName: string,
    orgConfig: VapiOrgConfig,
    organizationId: string,
    leadId: string,
    onStarted?: (vapiCallId: string) => Promise<void>
  ): Promise<CallResult> {
    try {
      const { vapiCallId } = await this.initiateCall(
        businessPhone,
        businessName,
        orgConfig,
        organizationId,
        leadId
      );
      await onStarted?.(vapiCallId);
      return await this.pollForCompletion(vapiCallId);
    } catch (error: any) {
      // Quota / cap / consent errors must propagate.
      if (
        error?.name === "QuotaExceededError" ||
        error?.name === "TrialCallCapExceededError" ||
        error?.name === "ConsentRequiredError" ||
        error?.name === "DNCBlockedError" ||
        error?.name === "NoAvailableNumberError" ||
        error?.name === "NumberNotProvisionedError"
      ) {
        throw error;
      }
      logger.error({
        code: error?.code,
        err: error?.message,
      }, "[vapi] Call Failed");
      return { status: "FAILED", durationSeconds: 0 };
    }
  }

  private async pollForCompletion(callId: string): Promise<CallResult> {
    const maxRetries = 80;
    let attempts = 0;

    while (attempts < maxRetries) {
      const delayMs = attempts < 10 ? 3000 : 5000;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      attempts++;

      try {
        const result = await this.fetchCallStatus(callId);
        if (result.status !== "IN_PROGRESS") return result;
      } catch (err: any) {
        logger.error({ code: err?.code, err: err?.message }, "[vapi] poll error");
      }
    }

    return {
      status: "FAILED",
      durationSeconds: 300,
      transcript: "Timeout waiting for call to end.",
      vapiCallId: callId,
    };
  }
}

// ---------------------------------------------------------------------
// Wave O2 — Sandbox end-of-call simulator.
//
// Posts a synthetic end-of-call payload to our own webhook handler so
// every downstream pipeline (CallLog upsert, prompt outcome
// attribution, transcript RAG, GHL push, scorecard worker) runs on
// fake data — same code paths as a real call, zero upstream spend.
// ---------------------------------------------------------------------

const SAMPLE_TRANSCRIPTS = [
  {
    booked: true,
    text: "AI: Hi, is this from Acme Plumbing?\nUser: Speaking, yeah.\nAI: I'm Alex from Callora — quick one, do you currently advertise on Google Ads?\nUser: We do, yeah.\nAI: Could I book a 15-min call with you Tuesday at 10am?\nUser: Sure, that works.\nAI: Booked. You'll get an email confirmation shortly. Thanks!",
  },
  {
    booked: false,
    text: "AI: Hi, is this from Springfield Dental?\nUser: This is Mary, who's calling?\nAI: Alex from Callora — are you the right person to ask about your marketing?\nUser: We're not interested, thanks.\nAI: No problem, have a good one.",
  },
  {
    booked: false,
    text: "AI: Hi, is this from Bay Area Roofing?\nUser: Yeah.\nAI: Quick question — do you currently spend on Google Ads?\nUser: We do but we're happy with our current vendor.\nAI: Got it. Mind if I send some info for later?\nUser: Sure, fine.\nAI: Will do, thanks.",
  },
];

async function simulateSandboxEndOfCall(fakeId: string, organizationId: string): Promise<void> {
  const sample = SAMPLE_TRANSCRIPTS[Math.floor(Math.random() * SAMPLE_TRANSCRIPTS.length)];
  const duration = 60 + Math.floor(Math.random() * 90);
  // Write directly to CallLog rather than POSTing the webhook to avoid
  // signature handling. Mimics the same fields the webhook upserts.
  try {
    // Marked since the dial: close the call, store nothing that was said (CAL-070).
    if (await isOrgClosed(organizationId)) {
      await prisma.callLog.update({
        where: { vapiCallId: fakeId },
        data: { status: "COMPLETED", duration, cost: 0, vapiCostCents: 0 },
      });
      return;
    }
    await prisma.callLog.update({
      where: { vapiCallId: fakeId },
      data: {
        status: "COMPLETED",
        duration,
        transcript: sample.text,
        summary: sample.booked
          ? "Prospect booked a meeting Tuesday 10am."
          : "Prospect declined; not interested or vendor-locked.",
        cost: 0,
        vapiCostCents: 0,
      },
    });
    if (sample.booked) {
      const log = await prisma.callLog.findUnique({ where: { vapiCallId: fakeId }, select: { leadId: true } });
      if (log?.leadId) {
        await prisma.lead.update({
          where: { id: log.leadId },
          data: { status: "QUALIFIED", interestScore: 75 },
        });
      }
    }
    logger.info({ orgId: organizationId, fakeId, booked: sample.booked }, "[vapi] sandbox call completed");
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "[vapi] sandbox simulator update failed");
  }
}
