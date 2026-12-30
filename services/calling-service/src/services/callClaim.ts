/**
 * CAL-081 — the claim around one outbound call, and how it is settled.
 *
 * `claimCall` writes the `ContactAttempt`, takes the usage unit and moves a
 * campaign lead to CALLING in one transaction, before Vapi is asked. No claim,
 * no call. The organisation always comes from the caller's verified id or from
 * the attempt's own row. Phone numbers and step keys are never logged.
 */
import {
  chargeInTx,
  claimStep,
  markAccepted,
  markUnknown,
  OUTREACH_NOTE,
  prisma,
  releaseStep,
} from "@callora/shared";
import { assertNotOptedOut } from "../compliance/optOut.js";
import { assertWithinTrialCap } from "./trialCap.js";
import { assertMinutesLeft } from "./planMinutes.js";

type Tx = Parameters<typeof claimStep>[0];

const POSTPONED = "PENDING_CALL_WINDOW";

/** May be dialled now: a lead scheduled for later waits for its time. */
function isWaiting(lead: { status: string; nextCallAt: Date | null; followUpAt: Date | null }): boolean {
  const passed = (at: Date) => at.getTime() <= Date.now();
  switch (lead.status) {
    case "NEW":
      return true;
    case "PENDING_RETRY":
      return !lead.nextCallAt || passed(lead.nextCallAt);
    case "PENDING_FOLLOWUP":
      return !lead.followUpAt || passed(lead.followUpAt);
    case POSTPONED:
      return lead.nextCallAt !== null && passed(lead.nextCallAt);
    default:
      return false;
  }
}

/** Attempts that have contacted the number, or may have. */
const CONTACTED = ["CLAIMED", "ACCEPTED", "UNKNOWN"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CallTarget =
  | {
      kind: "lead";
      campaignId: string;
      /** `Lead.callAttempts` as read when the run was made. */
      attempt: number;
      /** The campaign's `jobId`; absent for a follow-up run. */
      runId?: string;
    }
  | {
      kind: "outreach";
      sequenceId: string;
      step: number;
      recipientId?: string;
      /** Stored on the call log, where the webhook looks for the recipient. */
      callLogSummary?: string;
    }
  | {
      kind: "demo";
      /** `latestDemo().attempt`, read before the claim and never counted again. */
      attempt: number;
    };

export interface ClaimInput {
  organizationId: string;
  leadId: string;
  /** E.164, as checked by the preflight. */
  destination: string;
  units: number;
  target: CallTarget;
}

export interface CallClaim {
  id: string;
  organizationId: string;
  leadId: string;
  campaignId: string | null;
  /** `callAttempts` while this call is the lead's latest; null for outreach. */
  leadAttempt: number | null;
  previousStatus: string | null;
  callLogSummary?: string;
}

export type ClaimRefusal = "already_handled" | "duplicate" | "run_stopped";

export class CallClaimRefused extends Error {
  readonly name = "CallClaimRefused";
  constructor(
    readonly code: ClaimRefusal,
    /** State of the attempt that holds this step, if there is one. */
    readonly state?: string,
  ) {
    super(`Call not claimed: ${code}`);
  }
}

/** A Prisma error can quote its arguments, phone number included: pass on the code only. */
function withoutDetails(what: string) {
  return (err: unknown): never => {
    const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
    if (
      name === "CallClaimRefused" ||
      name === "QuotaExceededError" ||
      name === "TrialCallCapExceededError" ||
      name === "DNCBlockedError"
    ) {
      throw err;
    }
    throw Object.assign(new Error(`${what} failed`), { code });
  };
}

async function refuseTaken(tx: Tx, organizationId: string, stepKey: string): Promise<never> {
  const holder = await tx.contactAttempt.findFirst({
    where: { stepKey, organizationId },
    select: { state: true },
  });
  throw new CallClaimRefused("already_handled", holder?.state);
}

/** Also reads the organisation's status: blocked or deleted rolls everything back. */
async function takeUnits(tx: Tx, organizationId: string, units: number): Promise<void> {
  try {
    await chargeInTx(tx, organizationId, "VAPI_CALL", units);
  } catch (err: unknown) {
    // A trial's plan has the same limit. The reason to show is the trial's: a new month doesn't help.
    const { name, blocked } = (err ?? {}) as { name?: unknown; blocked?: unknown };
    if (name === "QuotaExceededError" && !blocked) await assertWithinTrialCap(organizationId, tx);
    throw err;
  }
  await assertWithinTrialCap(organizationId, tx, units);
  // A practice call takes no unit and no minutes.
  if (units > 0) await assertMinutesLeft(organizationId, tx);
}

/** Null: a duplicate number, whose lead is now marked. That mark has to commit. */
async function claimLead(
  tx: Tx,
  input: ClaimInput,
  target: Extract<CallTarget, { kind: "lead" }>,
): Promise<CallClaim | null> {
  const { organizationId, leadId, destination, units } = input;
  const { campaignId, attempt, runId } = target;

  // One claim at a time per campaign, so that two leads with one number can't
  // both pass, and a cancel is either seen here or waits for this claim.
  const [campaign] = await tx.$queryRaw<{ status: string; jobId: string | null; retryDelayHours: number }[]>`
    SELECT "status", "jobId", "retryDelayHours" FROM "Campaign"
    WHERE "id" = ${campaignId} AND "organizationId" = ${organizationId}
    FOR NO KEY UPDATE`;
  if (!campaign || (runId !== undefined && (campaign.status !== "RUNNING" || campaign.jobId !== runId))) {
    throw new CallClaimRefused("run_stopped");
  }

  const stepKey = `lead:${leadId}:${attempt + 1}`;
  const lead = await tx.lead.findFirst({
    where: { id: leadId, organizationId, campaignId },
    select: { status: true, callAttempts: true, nextCallAt: true, followUpAt: true },
  });
  if (!lead || !isWaiting(lead) || lead.callAttempts !== attempt) {
    return refuseTaken(tx, organizationId, stepKey);
  }
  const asRead = { id: leadId, organizationId, status: lead.status, callAttempts: attempt, deletedAt: null };

  // A retry was ordered one delay before it is due; a twin called since then has
  // been reached instead, and a call now would come too soon.
  // Not the postponed time: a twin number called before it must still count.
  // `followUpAt` outlives a postponement; without it, "ever".
  const due =
    lead.status === "PENDING_RETRY"
      ? lead.nextCallAt && new Date(lead.nextCallAt.getTime() - campaign.retryDelayHours * 3_600_000)
      : lead.status === "PENDING_FOLLOWUP" || lead.status === POSTPONED
        ? lead.followUpAt
        : null;
  const sameNumber = await tx.contactAttempt.findFirst({
    where: {
      organizationId,
      campaignId,
      destination,
      leadId: { not: leadId },
      state: { in: [...CONTACTED] },
      ...(due && { claimedAt: { gt: due } }),
    },
    select: { id: true },
  });
  if (sameNumber) {
    await tx.lead.updateMany({ where: asRead, data: { status: "SKIPPED_DUPLICATE" } });
    return null;
  }

  const moved = await tx.lead.updateMany({
    where: asRead,
    data: { status: "CALLING", callAttempts: { increment: 1 } },
  });
  if (moved.count !== 1) return refuseTaken(tx, organizationId, stepKey);

  const id = await claimStep(tx, {
    organizationId,
    channel: "CALL",
    stepKey,
    destination,
    units,
    campaignId,
    leadId,
  });
  if (!id) return refuseTaken(tx, organizationId, stepKey);
  await takeUnits(tx, organizationId, units);
  return {
    id,
    organizationId,
    leadId,
    campaignId,
    leadAttempt: attempt + 1,
    previousStatus: lead.status,
  };
}

/** A call outside a campaign: the claim and the unit, and the lead stays as it is. */
async function claimSingle(
  tx: Tx,
  input: ClaimInput,
  stepKey: string,
  extra: { recipientId?: string; callLogSummary?: string } = {},
): Promise<CallClaim> {
  const { organizationId, leadId, destination, units } = input;
  const id = await claimStep(tx, {
    organizationId,
    channel: "CALL",
    stepKey,
    destination,
    units,
    leadId,
    recipientId: extra.recipientId,
  });
  if (!id) return refuseTaken(tx, organizationId, stepKey);
  await takeUnits(tx, organizationId, units);
  return {
    id,
    organizationId,
    leadId,
    campaignId: null,
    leadAttempt: null,
    previousStatus: null,
    callLogSummary: extra.callLogSummary,
  };
}

const claimOutreach = (tx: Tx, input: ClaimInput, target: Extract<CallTarget, { kind: "outreach" }>) =>
  claimSingle(tx, input, `outreach:${target.sequenceId}:${target.step}:${input.destination}`, target);

/** A demo key holds a phone number (never log it) and is unique across all organisations. */
const demoKeys = (organizationId: string) => `demo:${organizationId}:`;

const claimDemo = (tx: Tx, input: ClaimInput, target: Extract<CallTarget, { kind: "demo" }>) =>
  claimSingle(tx, input, `${demoKeys(input.organizationId)}${input.destination}:${target.attempt}`);

export interface OpenCall {
  id: string;
  leadId: string;
  vapiCallId: string;
  createdAt: Date;
}

/** Longer than a call can last: Vapi ends one after 300 seconds. */
export const DEMO_RUNNING_MS = 15 * 60_000;

/**
 * The organisation's demo calls to this number. `attempt` numbers the next claim.
 * `running` is the lead of a call that may still be going on. One of which we never
 * learned whether Vapi took it counts as running, and then as over (D-021).
 * `lost`: Vapi took the last one long ago, and its end was never reported.
 */
export async function latestDemo(
  organizationId: string,
  destination: string,
): Promise<{ attempt: number; running: string | null; lost: OpenCall | null }> {
  try {
    const attempts = await prisma.contactAttempt.findMany({
      where: {
        organizationId,
        channel: "CALL",
        campaignId: null,
        destination,
        stepKey: { startsWith: demoKeys(organizationId) },
        state: { not: "RELEASED" },
      },
      orderBy: { claimedAt: "desc" },
      select: { state: true, claimedAt: true, leadId: true, vendorId: true },
    });
    const newest = attempts[0];
    const none = { attempt: attempts.length, running: null, lost: null };
    if (!newest) return none;
    const over = Date.now() - newest.claimedAt.getTime() >= DEMO_RUNNING_MS;
    if (newest.state === "CLAIMED" || newest.state === "UNKNOWN") {
      if (over) return none;
    } else {
      const log = newest.vendorId
        ? await prisma.callLog.findFirst({
            where: { vapiCallId: newest.vendorId, lead: { organizationId } },
            select: { id: true, leadId: true, status: true, createdAt: true },
          })
        : null;
      if (log && log.status !== "IN_PROGRESS") return none;
      if (over) {
        if (!log || !newest.vendorId) return none;
        const { id, leadId, createdAt } = log;
        return { ...none, lost: { id, leadId, createdAt, vapiCallId: newest.vendorId } };
      }
    }
    return { ...none, running: newest.leadId };
  } catch (err) {
    return withoutDetails("demo lookup")(err);
  }
}

/**
 * Throws `CallClaimRefused`, `QuotaExceededError`, `TrialCallCapExceededError` or
 * `DNCBlockedError`; nothing is kept then.
 */
export async function claimCall(input: ClaimInput): Promise<CallClaim> {
  const { target } = input;
  const claim = await prisma
    .$transaction(async (tx: Tx) => {
      const made = await (target.kind === "lead"
        ? claimLead(tx, input, target)
        : target.kind === "demo"
          ? claimDemo(tx, input, target)
          : claimOutreach(tx, input, target));
      // Last, after any wait for the campaign's lock: an opt-out saved since the
      // preflight rolls back the claim and the charge (CAL-097).
      if (made) await assertNotOptedOut(tx, input.destination, input.organizationId, input.leadId);
      return made;
    })
    .catch(withoutDetails("call claim"));
  if (!claim) throw new CallClaimRefused("duplicate");
  return claim;
}

/** The lead, only while it still waits for this very attempt: a re-arm stays. */
const stillCalling = (claim: CallClaim) => ({
  id: claim.leadId,
  organizationId: claim.organizationId,
  status: "CALLING",
  callAttempts: claim.leadAttempt as number,
});

/** Vapi gave an id. Returns the call log's id. */
export async function settleAccepted(claim: CallClaim, vapiCallId: string): Promise<string> {
  return prisma.$transaction(async (tx: Tx) => {
    // False if the webhook got here first; the rest is then already done.
    await markAccepted(tx, claim.id, vapiCallId);
    const callLog = await tx.callLog.upsert({
      where: { vapiCallId },
      update: { leadId: claim.leadId },
      create: {
        leadId: claim.leadId,
        campaignId: claim.campaignId,
        duration: 0,
        status: "IN_PROGRESS",
        vapiCallId,
        summary: claim.callLogSummary,
      },
    });
    if (claim.leadAttempt !== null) {
      await tx.lead.updateMany({ where: stillCalling(claim), data: { status: "CALLED" } });
    }
    return callLog.id;
  }).catch(withoutDetails("call settle"));
}

/**
 * Definitely not sent: the unit is given back and the lead waits again, or is
 * FAILED if Vapi refused this request for good.
 */
export async function settleReleased(claim: CallClaim, rejected: boolean): Promise<void> {
  await prisma.$transaction(async (tx: Tx) => {
    if (!(await releaseStep(tx, claim.id)) || claim.leadAttempt === null) return;
    await tx.lead.updateMany({
      where: stillCalling(claim),
      data: {
        status: rejected ? "FAILED" : (claim.previousStatus as string),
        callAttempts: { decrement: 1 },
      },
    });
  }).catch(withoutDetails("call release"));
}

export async function settleUnknown(claim: CallClaim): Promise<void> {
  await prisma.$transaction((tx: Tx) => markUnknown(tx, claim.id)).catch(withoutDetails("call settle"));
}

/**
 * A webhook for a call we have no id for: the attempt id we sent as the call's
 * `name` settles it as accepted. Call it only after the signature check. It can
 * only settle an existing attempt, inside that attempt's organisation.
 */
export async function adoptVendorCall(name: string, vapiCallId: string): Promise<void> {
  if (!UUID.test(name)) return;
  const attempt = await prisma.contactAttempt.findUnique({
    where: { id: name },
    select: {
      organizationId: true,
      channel: true,
      state: true,
      stepKey: true,
      campaignId: true,
      leadId: true,
      recipientId: true,
      claimedAt: true,
    },
  });
  const { leadId } = attempt ?? {};
  if (!attempt || !leadId || attempt.channel !== "CALL") return;
  if (attempt.state !== "CLAIMED" && attempt.state !== "UNKNOWN") return;

  await prisma.$transaction(async (tx: Tx) => {
    if (!(await markAccepted(tx, name, vapiCallId))) return;
    await tx.callLog.upsert({
      where: { vapiCallId },
      update: {},
      create: {
        leadId,
        campaignId: attempt.campaignId,
        duration: 0,
        status: "IN_PROGRESS",
        vapiCallId,
        // When it was dialled, or it could look newer than a later talk (CAL-225).
        createdAt: attempt.claimedAt,
        summary: attempt.recipientId ? `${OUTREACH_NOTE}${attempt.recipientId}\n` : undefined,
      },
    });
    if (!attempt.campaignId) return;
    await tx.lead.updateMany({
      where: {
        id: leadId,
        organizationId: attempt.organizationId,
        status: { in: ["CALLING", "CALL_UNKNOWN"] },
        callAttempts: Number(attempt.stepKey.split(":").pop()),
      },
      data: { status: "CALLED" },
    });
  }).catch(withoutDetails("call match"));
}
