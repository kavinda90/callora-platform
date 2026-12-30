/**
 * Callora's own emails that a user can turn off (CASL, CAN-SPAM). Password,
 * address and payment emails aren't among them (CAL-217).
 */
import jwt from "jsonwebtoken";
import { prisma } from "@callora/shared";

export const OPTIONAL_TEMPLATES = new Set(["welcome", "trialExpiry", "qualifiedLead", "callBack", "weeklyCoaching"]);

/** Stands in the footer until the email is sent: the link differs per person. */
export const UNSUBSCRIBE_LINK = "%%unsubscribe%%";

const BASE = (process.env.PUBLIC_GATEWAY_URL || process.env.APP_URL || "http://localhost:4000").replace(/\/$/, "");

/** routes/emailCompliance.ts reads it. The claim is not one that a login has. */
function unsubscribeUrl(userId: string): string {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET is not configured");
  return `${BASE}/api/email/unsubscribe?t=${encodeURIComponent(jwt.sign({ calloraUser: userId }, secret))}`;
}

/** Null when this person gets no optional email: unsubscribed, or not a user. */
export async function optionalEmail(to: string, html: string): Promise<{ html: string; headers: Record<string, string> } | null> {
  const user = await prisma.user.findUnique({ where: { email: to }, select: { id: true, optionalEmailsOffAt: true } });
  if (!user || user.optionalEmailsOffAt) return null;
  const url = unsubscribeUrl(user.id);
  return {
    html: html.split(UNSUBSCRIBE_LINK).join(url),
    headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

export async function turnOffOptionalEmails(userId: string): Promise<void> {
  await prisma.user.updateMany({
    where: { id: userId, optionalEmailsOffAt: null },
    data: { optionalEmailsOffAt: new Date() },
  });
}
