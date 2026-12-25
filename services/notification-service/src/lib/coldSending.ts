/**
 * The switch for cold and outreach email (CAL-126). Off unless
 * `COLD_EMAIL_SENDING_ENABLED` is exactly `true`. Whatever sends cold or
 * outreach email must ask `coldSendingEnabled()` first.
 */
import { prisma } from "@callora/shared";
import { SHADOW_NAME, pauseColdSequence, pauseOutreachSequence } from "./pauseBlockedOrgs.js";

export function coldSendingEnabled(): boolean {
  return process.env.COLD_EMAIL_SENDING_ENABLED === "true";
}

/** The 409 body of a launch or resume while the switch is off. */
export const COLD_EMAIL_OFF = {
  error: "cold_email_off",
  explanation: "Cold email isn't available yet. Sequences with an email step can't start.",
} as const;

export const COLD_EMAIL_OFF_ACTION = "WORK_PAUSED_COLD_EMAIL_OFF";

/**
 * Pauses every running cold sequence, and every running outreach sequence with
 * an email step, due or not, so that nothing starts by itself when the switch is
 * turned on. Recipients are not touched. Throws if anything can't be read or
 * written, so the tick ends without sending or dialling.
 */
export async function pauseColdWork(): Promise<void> {
  const cold = await prisma.coldSequence.findMany({
    where: { status: "RUNNING", name: { not: SHADOW_NAME } },
    select: { id: true, organizationId: true },
  });
  const outreach = await prisma.outreachSequence.findMany({
    where: { status: "RUNNING", steps: { some: { kind: "EMAIL" } } },
    select: { id: true, organizationId: true },
  });
  for (const s of cold) await pauseColdSequence(s.organizationId, s.id, COLD_EMAIL_OFF_ACTION);
  for (const s of outreach) await pauseOutreachSequence(s.organizationId, s.id, COLD_EMAIL_OFF_ACTION);
}
