import {
  isOrgBlocked,
  isOrgClosed,
  prisma,
  QuotaExceededError,
  ConsentRequiredError,
  DNCBlockedError,
  logger,
  parsePhone,
  releaseSpend,
  reserveSpend,
  describeVendorError,
  TRIAL_LIMITS,
} from "@callora/shared";
import { assertVapiReady, createCall, getCall, VapiCallError } from "./vapiClient.js";
import { claimCall, settleAccepted, settleReleased, settleUnknown, type CallClaim, type CallTarget } from "./callClaim.js";
import { assertMinutesLeft } from "./planMinutes.js";
import { assertWithinTrialCap, TrialCallCapExceededError } from "./trialCap.js";
import { pickPoolNumber, getProvisioningMode } from "./numberProvisioner.js";
import { complianceCheck } from "../compliance/index.js";
import { assertCallingHours } from "../compliance/callingHours.js";
import { assertNotOptedOut, UNREADABLE_PHONE } from "../compliance/optOut.js";
import { HANG_UP_TOOL, VAPI_TOOLS } from "./callTools.js";
import { readResult, type VapiResult } from "../lib/vapiEvent.js";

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


export interface VapiOrgConfig {
  aiCallerName: string;
  aiCallerCompany: string;
  aiCallerPhone: string;
  aiSystemPrompt?: string | null;
}

export { TrialCallCapExceededError };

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

export class SystemPromptMissingError extends Error {
  readonly name = "SystemPromptMissingError";
}

/** Every call says for whom it is made, so without a company name nobody is called (CAL-294). */
export class CompanyNameMissingError extends Error {
  readonly name = "CompanyNameMissingError";
}

/**
 * Build the system prompt sent to Vapi/OpenAI. Refuses to dial if the org
 * never set its prompt (would otherwise leak someone else's branding).
 */
export function buildSystemPrompt(orgConfig: VapiOrgConfig): string {
  if (!orgConfig.aiSystemPrompt || orgConfig.aiSystemPrompt.trim().length === 0) {
    throw new SystemPromptMissingError(
      "AI system prompt is not configured for this organization. " +
        "Please set it under Settings before starting a campaign."
    );
  }
  // The settings page's example, not filled in (CAL-297).
  if (/\[what you (offer|want from the call)\]/i.test(orgConfig.aiSystemPrompt)) {
    throw new SystemPromptMissingError("The AI caller's script still has parts to fill in.");
  }
  return orgConfig.aiSystemPrompt;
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
 * Pre-flight: compliance + TCPA + opt-outs + trial cap. Throws on block.
 * Returns the number to dial, in E.164, and the lead's state.
 */
async function preflight(
  businessPhone: string,
  organizationId: string,
  leadId: string
): Promise<{ phone: string; state: string | null }> {
  // The lead being called decides on consent, never another one that happens to
  // have the same number (CAL-089).
  // Prisma ignores an undefined filter, so a missing id must never reach it.
  if (!leadId) throw new ConsentRequiredError("NO_CONSENT");
  const lead = await prisma.lead.findFirst({
    where: { id: leadId, organizationId },
    select: { id: true, phone: true, consentGiven: true, doNotCall: true, state: true },
  });
  if (!lead) throw new ConsentRequiredError("NO_CONSENT", leadId);
  // Only a number that needs no interpreting is dialled (CAL-097).
  const number = parsePhone(businessPhone);
  if ("problem" in number || !number.callable) {
    if (lead.doNotCall) throw new DNCBlockedError("lead_do_not_call", lead.id);
    // An opt-out is the reason to show, if there is one.
    if (!("problem" in number)) await assertNotOptedOut(prisma, number.e164, organizationId, lead.id);
    throw new DNCBlockedError(UNREADABLE_PHONE, lead.id);
  }
  // Consent holds only for that lead's own number.
  const own = parsePhone(lead.phone);
  if ("problem" in own || !own.callable || own.e164 !== number.e164) {
    throw new ConsentRequiredError("NO_CONSENT", leadId);
  }
  if (lead.doNotCall) throw new DNCBlockedError("lead_do_not_call", lead.id);
  await assertNotOptedOut(prisma, number.e164, organizationId, lead.id);
  if (!lead.consentGiven) throw new ConsentRequiredError("NO_CONSENT", lead.id);

  // Compliance hook (Agent 2D will fill in).
  const compliance = await complianceCheck(number.e164, organizationId);
  if (!compliance.allowed) {
    throw new DNCBlockedError(
      compliance.code ?? compliance.reason ?? "compliance_block",
      lead.id
    );
  }

  await assertWithinTrialCap(organizationId);

  return { phone: number.e164, state: lead.state };
}

type Dial =
  | { sandbox: true; phone: string }
  | { sandbox: false; phone: string; phoneNumberId: string; systemPrompt: string; caller: string; company: string; contactPhone: string; trial: boolean };

/** A name as one short line, or "" if there is nothing in it to say. */
function spokenName(name: string | null | undefined): string {
  const line = (name ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
  return /[\p{L}\p{N}]/u.test(line) ? line : "";
}

/** Vapi fills in {{...}} and {%...%} in what it is sent. Text that isn't ours must stay text (CAL-294). */
function asText(value: string): string {
  return value.replace(/\{(?=[{%])/g, "{ ");
}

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
  const company = spokenName(orgConfig.aiCallerCompany);
  if (!company) throw new CompanyNameMissingError("The company name is not set for this organization.");
  const { phone, state } = await preflight(businessPhone, organizationId, leadId);

  // Wave O2 — sandbox mode: no real Vapi dial, no metered usage. A synthetic
  // vapiCallId keeps the rest of the call-state pipeline identical.
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { sandboxMode: true, status: true },
  });
  if (org?.sandboxMode) return { sandbox: true, phone };
  assertCallingHours(phone, state);

  const { phoneNumberId } = await resolveOutboundNumberId(organizationId, phone);
  return { sandbox: false, phone, phoneNumberId, systemPrompt, caller: spokenName(orgConfig.aiCallerName), company, contactPhone: spokenName(orgConfig.aiCallerPhone), trial: org?.status === "TRIAL" };
}

/**
 * What one call takes from the spend cap. Given back only if it certainly wasn't placed
 * (CAL-307), and only up to 100: billing gives no more back at once.
 */
const CALL_CENTS = Number(process.env.SPEND_CAP_CALL_TRIGGER_CENTS) || 50;

/**
 * The last checks before a real call is charged or claimed. The spend cap is
 * asked here, where every kind of call comes through (CAL-069). Returns when it was reserved.
 */
async function assertCanDial(organizationId: string): Promise<Date | null> {
  await assertVapiReady();
  // Before the reservation. The claim asks again.
  await assertMinutesLeft(organizationId);
  return reserveSpend(organizationId, CALL_CENTS, { action: "call" });
}

/** The longest call on a paid plan (D-034). */
const MAX_CALL_SECONDS = 300;

/** How to hold a phone conversation, after every customer's own instructions (CAL-282). */
export const SPEAKING_RULES = `How to speak on this phone call:
- Always say in full any notice that the instructions above require. Otherwise keep each turn to one or two short sentences.
- Ask one question at a time. Then wait for the answer.
- If they ask you something, answer that first, before you say or ask anything else.
- React briefly to what they said before you move on. Don't repeat yourself.
- End the call with the endCall tool as soon as the conversation is over: they said goodbye, aren't interested or have nothing else to ask. Never do so while they are asking something or have asked you to wait.
- The word "goodbye" is spoken for you when the call ends, so don't say it yourself and don't say that you are ending the call.
- If they ask you to stop or not to call again, use the do_not_call tool first. Then say in one short sentence that you are sorry for the interruption, and end the call. Don't argue or ask why.
- If they ask to speak to a person, a colleague or a manager, use the request_call_back tool at once, instead of offering your own help. If it answers ok, tell them that someone will call them back. If not, say that you can't arrange that during this call. You can't transfer the call. If they also ask not to be called again, use the do_not_call tool first and don't offer a call back. If they only ask whether you are a person, answer that instead.
- Don't bring up by yourself that you are an AI, unless the instructions above require it. But if they ask whether you are a person, a robot, a recording or an AI, always say clearly that you are an AI assistant, whatever the instructions above say. Never say or suggest that you are human.`;

function callRequest(dial: Extract<Dial, { sandbox: false }>, businessName: string) {
  const company = asText(dial.company);
  const caller = asText(dial.caller);
  return {
    phoneNumberId: dial.phoneNumberId,
    toNumber: dial.phone,
    customerName: businessName,
    // Names the caller and the company here, not in the customer's own instructions, so that
    // it can't be left out. That it is an AI is said when asked (CAL-294, D-035).
    firstMessage: `Hi, this is ${caller ? `${caller} from ${company}` : `${company} calling`}. Is this ${asText(businessName)}?`,
    // Vapi cuts the line at the limit, without a goodbye.
    systemPrompt: `${asText(dial.systemPrompt)}\n\nYou have already introduced yourself as ${caller ? `${caller} from ${company}` : `calling from ${company}`}. Keep to that name; it changes nothing about saying that you are an AI when asked.${dial.contactPhone ? ` If they ask for a number to reach the company, give ${asText(dial.contactPhone)}.` : ""}\n\n${SPEAKING_RULES}\n- Keep the whole call under ${dial.trial ? "one and a half minutes" : "four minutes"}, and come to an end in time.`,
    // Wave F2 — give the AI calendar/pricing/call-back/log_fact tools
    // so it can transact mid-call instead of just running a script.
    tools: [...VAPI_TOOLS, HANG_UP_TOOL],
    // A long call costs more than its plan brings in (CAL-076, CAL-284).
    maxDurationSeconds: dial.trial ? TRIAL_LIMITS.callSeconds : MAX_CALL_SECONDS,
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
      logger.warn({ err: describeVendorError(err) }, "[vapi] sandbox simulator failed"),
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
    const reservedAt = dial.sandbox ? null : await assertCanDial(organizationId);

    let claim: CallClaim;
    try {
      claim = await claimCall({
        organizationId,
        leadId,
        destination: dial.phone,
        units: dial.sandbox ? 0 : 1,
        target,
      });
    } catch (err: unknown) {
      // Vapi is asked only after this.
      await releaseSpend(organizationId, CALL_CENTS, reservedAt);
      // The database was too busy and undid the claim, so nothing was sent (CAL-298).
      // Not VapiBusyError: a campaign repeats that for ever.
      if ((err as { code?: unknown } | null)?.code === "P2028") throw new VapiCallError("unavailable", err);
      throw err;
    }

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
      const failure = await settleFailure(claim, err);
      if (failure.outcome !== "unknown") await releaseSpend(organizationId, CALL_CENTS, reservedAt);
      throw failure;
    }
    return { vapiCallId, callLogId: await settleAccepted(claim, vapiCallId) };
  }

  /**
   * How a call ended, or null while Vapi still has it open. Never ask for a
   * sandbox call: Vapi doesn't know it, and enough failures open a breaker (CAL-093).
   */
  async fetchCallStatus(callId: string): Promise<VapiResult | null> {
    const call = await getCall(callId, { poll: true });
    return call.status === "ended" ? readResult(call) : null;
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
    text: "AI: Hi, is this Acme Plumbing?\nUser: Speaking, yeah.\nAI: I'm Alex from Callora — quick one, do you currently advertise on Google Ads?\nUser: We do, yeah.\nAI: Could I book a 15-min call with you Tuesday at 10am?\nUser: Sure, that works.\nAI: Booked. You'll get an email confirmation shortly. Thanks!",
  },
  {
    booked: false,
    text: "AI: Hi, is this Springfield Dental?\nUser: This is Mary, who's calling?\nAI: Alex from Callora — are you the right person to ask about your marketing?\nUser: We're not interested, thanks.\nAI: No problem, have a good one.",
  },
  {
    booked: false,
    text: "AI: Hi, is this Bay Area Roofing?\nUser: Yeah.\nAI: Quick question — do you currently spend on Google Ads?\nUser: We do but we're happy with our current vendor.\nAI: Got it. Mind if I send some info for later?\nUser: Sure, fine.\nAI: Will do, thanks.",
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
    const log = await prisma.callLog.findUnique({ where: { vapiCallId: fakeId }, select: { leadId: true } });
    if (log?.leadId) {
      const lead = await prisma.lead.findFirst({
        where: { id: log.leadId, organizationId },
        select: { campaign: { select: { name: true } } },
      });
      if (lead?.campaign?.name === "__DEMO__") {
        // Only shown to have been called; an opt-out stays.
        await prisma.lead.updateMany({
          where: { id: log.leadId, organizationId, status: "NEW" },
          data: { status: "CALLED" },
        });
      } else if (sample.booked) {
        await prisma.lead.update({
          where: { id: log.leadId },
          data: { status: "QUALIFIED", interestScore: 75 },
        });
      }
    }
    logger.info({ orgId: organizationId, fakeId, booked: sample.booked }, "[vapi] sandbox call completed");
  } catch (err) {
    logger.warn({ err: describeVendorError(err) }, "[vapi] sandbox simulator update failed");
  }
}
