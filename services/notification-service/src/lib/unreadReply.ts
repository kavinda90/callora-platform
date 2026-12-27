/**
 * CAL-031 — someone replied, and the reply hasn't been read and judged yet. It may
 * ask us to stop, so cold email and outreach, calls included, wait for it.
 *
 * Kept in ResendWebhookEvent, one row per reply, without the address: `type` names
 * the organisation and, by a hash, the person. `processedAt` is the end of the
 * wait; null is for good. Whoever cleans that table must keep the rows with null.
 */
import crypto from "node:crypto";
import { prisma } from "@callora/shared";

/** Resend's attempts are at most 10 hours apart: nothing goes out between two. */
const WAIT_MS = 12 * 60 * 60 * 1000;

type Db = Pick<typeof prisma, "resendWebhookEvent">;

const rowId = (replyId: string) => `unread:${replyId}`;
const personKey = (organizationId: string, email: string) =>
  `inbound.unread:${organizationId}:${crypto.createHash("sha256").update(JSON.stringify([organizationId, email.toLowerCase()])).digest("hex")}`;

/** `forGood`: the text can never be read. */
export async function waitForReply(replyId: string, organizationId: string, email: string, forGood = false): Promise<void> {
  const id = rowId(replyId);
  const type = personKey(organizationId, email);
  const processedAt = forGood ? null : new Date(Date.now() + WAIT_MS);
  await prisma.resendWebhookEvent.upsert({ where: { id }, update: { processedAt }, create: { id, type, processedAt } });
}

/** The reply has been judged. A wait for good stays. */
export async function replyJudged(replyId: string): Promise<void> {
  await prisma.resendWebhookEvent.updateMany({ where: { id: rowId(replyId), processedAt: { not: null } }, data: { processedAt: new Date() } });
}

export async function hasUnreadReply(db: Db, organizationId: string, email: string): Promise<boolean> {
  const row = await db.resendWebhookEvent.findFirst({
    where: { type: personKey(organizationId, email), OR: [{ processedAt: null }, { processedAt: { gt: new Date() } }] },
    select: { id: true },
  });
  return row !== null;
}
