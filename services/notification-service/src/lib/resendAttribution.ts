/**
 * Which tenant does an outbound Resend event belong to? (CAL-038)
 *
 * The org comes only from our own rows, matched by the provider message id in a
 * Svix-signed event. It never comes from the payload or the recipient address.
 * The lookups are cross-org by design: the caller is Resend and has no org.
 *
 * findOwningRows only reads. attributeResendEvent is pure.
 */
import { prisma } from "@callora/shared";
import type { ColdSendRow } from "./coldSendEvents.js";

export interface MatchedColdSend extends ColdSendRow {
  organizationId: string;
  email: string;
}

export interface MatchedEmailSend {
  id: string;
  campaignId: string;
  organizationId: string;
  email: string;
  deliveredAt: Date | null;
  openedAt: Date | null;
  clickedAt: Date | null;
  bouncedAt: Date | null;
  complainedAt: Date | null;
  unsubscribedAt: Date | null;
}

export interface MatchedEmailLog {
  id: string;
  organizationId: string | null;
  recipient: string;
}

export interface OwningRows {
  coldSend: MatchedColdSend | null;
  emailSend: MatchedEmailSend | null;
  emailLogs: MatchedEmailLog[]; // oldest first
}

export interface Attribution {
  kind: "org" | "platform" | "unmatched" | "conflicting";
  /** Non-null only when kind is "org"; never undefined. */
  organizationId: string | null;
  /** Lower-cased; "" when there is none. */
  address: string;
}

export const MAX_EMAIL_LOG_MATCHES = 20;

/** Event types whose handling uses EmailLog rows or the attribution built from them. */
const EMAIL_LOG_EVENT_TYPES: ReadonlySet<string> = new Set([
  "email.bounced",
  "email.delivery_delayed",
  "email.complained",
  "email.delivered",
  "email.opened",
  "email.clicked",
]);

/** Reads only. No message id: returns empty rows without querying. */
export async function findOwningRows(
  providerMessageId: string | undefined,
  type: string
): Promise<OwningRows> {
  // Guard first: an `undefined` filter would match every row.
  if (!providerMessageId) return { coldSend: null, emailSend: null, emailLogs: [] };

  // Sequential (one pool connection at a time), indexed lookups first.
  const coldSend: MatchedColdSend | null = await prisma.coldSend.findUnique({
    where: { providerMessageId },
  });
  const emailSend: MatchedEmailSend | null = await prisma.emailSend.findUnique({
    where: { providerMessageId },
  });
  // EmailLog.providerMessageId is neither unique nor indexed: read every match
  // (one over the limit, to detect overflow), and only when the result is used.
  const emailLogs: MatchedEmailLog[] = EMAIL_LOG_EVENT_TYPES.has(type)
    ? await prisma.emailLog.findMany({
        where: { providerMessageId },
        select: { id: true, organizationId: true, recipient: true },
        orderBy: { createdAt: "asc" },
        take: MAX_EMAIL_LOG_MATCHES + 1,
      })
    : [];

  return { coldSend, emailSend, emailLogs };
}

/** Pure. */
export function attributeResendEvent(
  rows: OwningRows,
  payloadTo: string | undefined
): Attribution {
  const { coldSend, emailSend, emailLogs } = rows;
  const matched = [coldSend, emailSend, ...emailLogs].filter((row) => row !== null);
  const orgs = new Set(matched.map((row) => row.organizationId ?? null));
  const fallback = (payloadTo ?? "").toLowerCase();

  if (matched.length === 0) {
    return { kind: "unmatched", organizationId: null, address: fallback };
  }
  // Over the limit we have not seen every row, so nothing can be attributed.
  if (emailLogs.length > MAX_EMAIL_LOG_MATCHES || orgs.size > 1) {
    return { kind: "conflicting", organizationId: null, address: fallback };
  }

  const [organizationId] = orgs;
  const address = (
    coldSend?.email ||
    emailSend?.email ||
    emailLogs[0]?.recipient ||
    fallback
  ).toLowerCase();
  return { kind: organizationId === null ? "platform" : "org", organizationId, address };
}
