/**
 * CAL-169 — every email is claimed (one `ContactAttempt`) before it is sent, so
 * that a restart, a rerun or a second job never mails a person twice. The claim,
 * its usage unit and the send's row are written in one transaction.
 *
 * `to` and `stepKey` hold or derive from an address: never log them.
 */
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { prisma, chargeInTx, claimStep, markAccepted, markUnknown, releaseStep } from "@callora/shared";

/** A cold or outreach email that certainly didn't go out is tried again after this. */
export const RETRY_AFTER_MS = 30 * 60_000;
/** Another job holds the claim: look again. */
export const CLAIMED_RECHECK_MS = 5 * 60_000;
const SETTLE_TRIES = 3;
const SETTLE_WAIT_MS = 250;

export type Tx = Parameters<typeof claimStep>[0];
export type AttemptState = "CLAIMED" | "ACCEPTED" | "UNKNOWN" | "RELEASED";

export type Outcome =
  | { kind: "sent"; vendorId: string }
  | { kind: "refused"; retry: boolean }
  | { kind: "unknown" };

export interface EmailItem {
  stepKey: string;
  to: string;
  /** The row `record` writes, or the automation run. */
  recipientId: string;
}

const sha256 = (address: string) => createHash("sha256").update(address.toLowerCase()).digest("hex");

export const coldStepKey = (recipientId: string, order: number) => `cold:${recipientId}:${order}`;
export const marketingStepKey = (campaignId: string, address: string) =>
  `marketing:${campaignId}:${sha256(address)}`;
export const outreachStepPrefix = (sequenceId: string) => `outreach:${sequenceId}:`;
export const outreachStepKey = (sequenceId: string, order: number, address: string) =>
  `${outreachStepPrefix(sequenceId)}${order}:${sha256(address)}`;

export const automationStepKey = (runId: string, step: number) => `automation:${runId}:${step}`;

export async function findEmailAttempt(
  organizationId: string,
  stepKey: string,
): Promise<{ state: AttemptState; recipientId: string | null } | null> {
  return prisma.contactAttempt.findFirst({
    where: { stepKey, organizationId },
    select: { state: true, recipientId: true },
  });
}

/**
 * The quota check ahead of a paid step: the charge itself, rolled back. The unit
 * is only taken with the claim.
 */
export async function assertEmailQuota(organizationId: string): Promise<void> {
  const rollback = new Error("quota check");
  try {
    await prisma.$transaction(async (tx: Tx) => {
      await chargeInTx(tx, organizationId, "EMAIL", 1);
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

/** Thrown by `record` to undo a claim: the person replied, or the sequence was paused, since we looked. */
export class StepGoneError extends Error {
  constructor() {
    super("not at this step any more");
    this.name = "StepGoneError";
  }
}

/** A `ColdSend` id that fits a reply token (lib/replyToken.ts). */
export const newSendId = () => randomUUID().replace(/-/g, "");

/**
 * One transaction: opt-outs, claims, charge, rows. Throws if the opt-outs can't
 * be read, the plan refuses (`QuotaExceededError`) or `record` throws, and then
 * nothing is kept.
 */
export async function claimEmails<T extends EmailItem>(
  organizationId: string,
  items: T[],
  record: (tx: Tx, won: Array<T & { attemptId: string }>) => Promise<void>,
): Promise<{
  won: Array<T & { attemptId: string }>;
  taken: Array<T & { state: AttemptState }>;
  suppressed: Array<T & { reason: string }>;
}> {
  return prisma.$transaction(async (tx: Tx) => {
    const optOuts: Array<{ email: string; reason: string }> = await tx.emailSuppression.findMany({
      where: {
        email: { in: items.map((i) => i.to.toLowerCase()) },
        OR: [{ organizationId }, { organizationId: null }],
      },
      select: { email: true, reason: true },
    });
    const reasons = new Map(optOuts.map((o) => [o.email, o.reason]));

    const won: Array<T & { attemptId: string }> = [];
    const taken: Array<T & { state: AttemptState }> = [];
    const suppressed: Array<T & { reason: string }> = [];
    // Address order, so that two copies of a batch can't deadlock.
    const ordered = [...items].sort((a, b) => (a.to.toLowerCase() < b.to.toLowerCase() ? -1 : 1));
    for (const item of ordered) {
      const to = item.to.toLowerCase();
      const reason = reasons.get(to);
      if (reason !== undefined) {
        suppressed.push({ ...item, reason });
        continue;
      }
      const attemptId = await claimStep(tx, {
        organizationId,
        channel: "EMAIL",
        stepKey: item.stepKey,
        destination: to,
        units: 1,
        recipientId: item.recipientId,
      });
      if (attemptId) {
        won.push({ ...item, attemptId });
        continue;
      }
      const row = await tx.contactAttempt.findFirst({
        where: { stepKey: item.stepKey, organizationId },
        select: { state: true },
      });
      // Taken but not ours to read: hold.
      taken.push({ ...item, state: row?.state ?? "UNKNOWN" });
    }

    if (won.length) {
      await chargeInTx(tx, organizationId, "EMAIL", won.length);
      await record(tx, won);
    }
    return { won, taken, suppressed };
  });
}

/**
 * One transaction, tried 3 times: the state of the attempt and whatever `also`
 * moves on with it. If it never saves, the claim expires to UNKNOWN.
 */
export async function settleEmail(
  attemptId: string,
  outcome: Outcome,
  also: (tx: Tx) => Promise<void>,
): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      await prisma.$transaction(async (tx: Tx) => {
        const changed =
          outcome.kind === "sent"
            ? await markAccepted(tx, attemptId, outcome.vendorId)
            : outcome.kind === "unknown"
              ? await markUnknown(tx, attemptId)
              : await releaseStep(tx, attemptId);
        // Unchanged means settled before, so `also` must not count twice. The
        // timer may have marked it UNKNOWN first; what follows from that is safe.
        if (changed || outcome.kind === "unknown") await also(tx);
      });
      return;
    } catch (err) {
      if (tries >= SETTLE_TRIES) throw err;
      await sleep(SETTLE_WAIT_MS * tries);
    }
  }
}

interface ErrorShape {
  name?: unknown;
  status?: unknown;
  code?: unknown;
  responseCode?: unknown;
  command?: unknown;
  syscall?: unknown;
}

const REFUSED: Outcome = { kind: "refused", retry: false };
const LATER: Outcome = { kind: "refused", retry: true };
const UNKNOWN: Outcome = { kind: "unknown" };
const SMTP_COMMANDS: unknown[] = ["MAIL FROM", "RCPT TO", "DATA"];

/** What a failed send means (D-012). Anything not listed is unknown. */
export function outcomeOf(err: unknown): Outcome {
  const e = (err ?? {}) as ErrorShape;
  // Resend: by name, so that this file doesn't load the client.
  if (e.name === "ResendNotSentError") return LATER;
  // lib/mailServer.ts: no connection was made.
  if (e.name === "MailSettingsError") return LATER;
  if (e.name === "ResendError" && typeof e.status === "number") {
    if ([401, 403, 429].includes(e.status)) return LATER;
    if (e.status === 408 || e.status === 409) return UNKNOWN;
    return e.status >= 400 && e.status < 500 ? REFUSED : UNKNOWN;
  }
  // The mail server. A lost connection looks the same before and after the message.
  if (typeof e.responseCode === "number" && SMTP_COMMANDS.includes(e.command)) {
    if (e.responseCode >= 500 && e.responseCode < 600) return REFUSED;
    if (e.responseCode >= 400 && e.responseCode < 500) return LATER;
    return UNKNOWN;
  }
  if (e.code === "EAUTH" || e.code === "EDNS" || e.syscall === "connect") return LATER;
  return UNKNOWN;
}
