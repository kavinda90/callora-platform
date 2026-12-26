/**
 * CAL-081 — one `ContactAttempt` row per intended contact, written before the
 * vendor is asked, so that a restart, a rerun or a second click never contacts a
 * person twice. CLAIMED → ACCEPTED, UNKNOWN or RELEASED; UNKNOWN → ACCEPTED.
 *
 * Every change is a compare-and-set on the state. The organisation always comes
 * from the caller's own row or token. `destination` and `stepKey` can hold a
 * phone number: never log them.
 */
import { randomUUID } from "node:crypto";
import { reportError } from "../observability/wire.js";
import type { ContactChannel, Prisma } from "../prisma/generated/index.js";
import prisma from "../prisma/index.js";

/**
 * An unknown attempt keeps its usage unit, because the vendor may have billed us
 * (D-012). With `false` it is given back when marked, and is not charged again
 * if a webhook accepts the attempt later.
 */
export const UNKNOWN_KEEPS_UNIT: boolean = true;

export interface ClaimInput {
  organizationId: string;
  channel: ContactChannel;
  stepKey: string;
  destination: string;
  /** Units the caller takes with `chargeInTx` in the same transaction. */
  units: number;
  /** Campaign calls only, never outreach: settling then moves the lead. */
  campaignId?: string | null;
  leadId?: string | null;
  recipientId?: string | null;
}

/** The attempt's id, or null if the step is taken. A RELEASED step can be claimed again. */
export async function claimStep(tx: Prisma.TransactionClient, input: ClaimInput): Promise<string | null> {
  const { stepKey, organizationId, channel, destination, units } = input;
  const data = {
    state: "CLAIMED" as const,
    channel,
    destination,
    units,
    campaignId: input.campaignId ?? null,
    leadId: input.leadId ?? null,
    recipientId: input.recipientId ?? null,
    claimedAt: new Date(),
  };
  const id = randomUUID();
  // ON CONFLICT DO NOTHING: a failed insert would abort the whole transaction.
  const created = await tx.contactAttempt.createMany({
    data: [{ id, stepKey, organizationId, ...data }],
    skipDuplicates: true,
  });
  if (created.count === 1) return id;

  const reclaimed = await tx.contactAttempt.updateMany({
    where: { stepKey, organizationId, state: "RELEASED" },
    data: { ...data, vendorId: null, settledAt: null },
  });
  if (reclaimed.count === 0) return null;
  const row = await tx.contactAttempt.findFirst({ where: { stepKey, organizationId }, select: { id: true } });
  return row?.id ?? null;
}

/** The vendor gave an id. False if the attempt is already settled as accepted or released. */
export async function markAccepted(tx: Prisma.TransactionClient, id: string, vendorId: string): Promise<boolean> {
  const { count } = await tx.contactAttempt.updateMany({
    where: { id, state: { in: ["CLAIMED", "UNKNOWN"] } },
    data: { state: "ACCEPTED", vendorId, settledAt: new Date() },
  });
  return count === 1;
}

const ATTEMPT = {
  organizationId: true,
  channel: true,
  stepKey: true,
  units: true,
  claimedAt: true,
  campaignId: true,
  leadId: true,
} as const;

/** Returns units to the month they were taken from, which may not be this one. */
async function giveBack(
  tx: Prisma.TransactionClient,
  attempt: { organizationId: string; channel: ContactChannel; units: number; claimedAt: Date },
): Promise<void> {
  if (attempt.units <= 0) return;
  const periodStart = new Date(attempt.claimedAt.getFullYear(), attempt.claimedAt.getMonth(), 1);
  const field = attempt.channel === "CALL" ? "callsMade" : "emailsSent";
  await tx.usageRecord.updateMany({
    where: { organizationId: attempt.organizationId, periodStart },
    data: { [field]: { decrement: attempt.units } },
  });
}

/**
 * Maybe accepted: the recipient is not contacted again. The one place that sets
 * a lead to CALL_UNKNOWN, and only while it is still on this attempt.
 */
export async function markUnknown(tx: Prisma.TransactionClient, id: string): Promise<boolean> {
  const attempt = await tx.contactAttempt.findUnique({ where: { id }, select: ATTEMPT });
  if (!attempt) return false;
  const { count } = await tx.contactAttempt.updateMany({
    where: { id, state: "CLAIMED" },
    data: { state: "UNKNOWN", settledAt: new Date(), ...(!UNKNOWN_KEEPS_UNIT && { units: 0 }) },
  });
  if (count === 0) return false;
  if (!UNKNOWN_KEEPS_UNIT) await giveBack(tx, attempt);
  if (attempt.channel === "CALL" && attempt.campaignId && attempt.leadId) {
    await tx.lead.updateMany({
      where: {
        id: attempt.leadId,
        organizationId: attempt.organizationId,
        status: "CALLING",
        // lead:<leadId>:<n>. A newer attempt's lead is not ours to change.
        callAttempts: Number(attempt.stepKey.split(":").pop()),
      },
      data: { status: "CALL_UNKNOWN" },
    });
  }
  return true;
}

/**
 * Definitely not sent: gives the units back and lets the step be claimed again.
 * The caller puts the lead or recipient back, in the same transaction.
 */
export async function releaseStep(tx: Prisma.TransactionClient, id: string): Promise<boolean> {
  const attempt = await tx.contactAttempt.findUnique({ where: { id }, select: ATTEMPT });
  if (!attempt) return false;
  const { count } = await tx.contactAttempt.updateMany({
    where: { id, state: "CLAIMED" },
    data: { state: "RELEASED", units: 0, settledAt: new Date() },
  });
  if (count === 0) return false;
  await giveBack(tx, attempt);
  return true;
}

/**
 * Claims that nobody settled (the process died) become UNKNOWN, for all
 * organisations. Returns how many. `olderThanMs` must exceed the vendor timeout.
 */
export async function expireClaims(olderThanMs: number): Promise<number> {
  const stale = await prisma.contactAttempt.findMany({
    where: { state: "CLAIMED", claimedAt: { lt: new Date(Date.now() - olderThanMs) } },
    select: { id: true },
    orderBy: { claimedAt: "asc" },
    take: 500,
  });
  let expired = 0;
  for (const { id } of stale) {
    try {
      if (await prisma.$transaction((tx) => markUnknown(tx, id))) expired++;
    } catch (err) {
      // One bad row must not keep the others claimed. Only safe fields are logged.
      reportError("job", "claims", err);
    }
  }
  return expired;
}
