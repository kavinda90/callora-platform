import { prisma } from "@callora/shared";

export type SuppressionReason = "COMPLAINED" | "UNSUBSCRIBED" | "BOUNCED" | "MANUAL";

// For each new reason, the stored reasons it may replace (equal or lower):
// COMPLAINED > UNSUBSCRIBED > BOUNCED > MANUAL. A stored reason outside this
// list is in no entry, so it is never overwritten.
const REPLACEABLE: Record<SuppressionReason, SuppressionReason[]> = {
  COMPLAINED: ["COMPLAINED", "UNSUBSCRIBED", "BOUNCED", "MANUAL"],
  UNSUBSCRIBED: ["UNSUBSCRIBED", "BOUNCED", "MANUAL"],
  BOUNCED: ["BOUNCED", "MANUAL"],
  MANUAL: ["MANUAL"],
};

interface SuppressionWrite {
  email: string;
  organizationId: string | null;
  reason: SuppressionReason;
  source: string;
}

function hasCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}

const MAX_TRIES = 5;

async function writeSuppression(write: SuppressionWrite): Promise<void> {
  const { email, organizationId, reason, source } = write;

  for (let i = 0; i < MAX_TRIES; i++) {
    const existing = await prisma.emailSuppression.findFirst({ where: { email, organizationId } });
    if (!existing) {
      try {
        await prisma.emailSuppression.create({ data: { email, organizationId, reason, source } });
        return;
      } catch (err: unknown) {
        // Another request created it first: look again.
        if (!hasCode(err, "P2002")) throw err;
        continue;
      }
    }
    if (!(REPLACEABLE[reason] as string[]).includes(existing.reason)) return;
    // The precedence condition is in the UPDATE's WHERE, so a stronger reason
    // committed after our read is not overwritten.
    const { count } = await prisma.emailSuppression.updateMany({
      where: { email, organizationId, reason: { in: REPLACEABLE[reason] } },
      data: { reason, source },
    });
    if (count) return;
    // Made stronger since it was read, or deleted: an admin can remove a block that was
    // set by hand, and this one must not be lost with it (CAL-312). Look again.
  }
  // Resend and the reply job try again. On the unsubscribe page and the one-click
  // button only the person, or their mail program, can.
  throw new Error("suppression not saved: it kept changing");
}

/**
 * Add an email suppression, or strengthen an existing one. A write replaces
 * `reason` and `source` only when the new reason is equal or higher:
 * COMPLAINED > UNSUBSCRIBED > BOUNCED > MANUAL.
 *
 * `organizationId: null` is a global row. The null filter must stay explicit:
 * `undefined` would match (and overwrite) every org's row, so it is normalised
 * to null on entry.
 *
 * An org-scoped write for a deleted organisation fails on the foreign key
 * (P2003) and is written as a global row instead. The check is on the code
 * alone because `organizationId` is the model's only foreign key; narrow it if
 * a second one is added.
 *
 * Do not call this inside `$transaction`: a P2002 or P2003 aborts the Postgres
 * transaction, so the recovery would fail.
 */
export async function upsertSuppression(args: SuppressionWrite): Promise<void> {
  const { reason, source } = args;
  const email = args.email.toLowerCase();
  const organizationId = args.organizationId ?? null;

  try {
    await writeSuppression({ email, organizationId, reason, source });
  } catch (err: unknown) {
    if (organizationId === null || !hasCode(err, "P2003")) throw err;
    // No address and no error object: both can carry personal data.
    console.warn("[suppression] organisation not found, writing a global row:", {
      organizationId,
      reason,
      source,
    });
    await writeSuppression({ email, organizationId: null, reason, source });
  }
}
