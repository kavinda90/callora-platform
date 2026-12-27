/**
 * The unsubscribe link and headers of every email that a customer sends: cold and
 * outreach email, marketing campaigns and automations (CASL, CAN-SPAM; CAL-127).
 * routes/emailCompliance.ts reads the link. It has no end date.
 */
import jwt from "jsonwebtoken";

const PUBLIC_BASE = process.env.PUBLIC_GATEWAY_URL || process.env.APP_URL || "http://localhost:4000";
export const UNSUB_BASE = `${PUBLIC_BASE.replace(/\/$/, "")}/api/email/unsubscribe`;

/**
 * Unsubscribe tokens are verified by routes/emailCompliance.ts with NEXTAUTH_SECRET,
 * so they must be signed with exactly that key. Signing them with the tracking key
 * broke every cold-email unsubscribe link whenever COLD_EMAIL_TRACK_SECRET was set. (CAL-019)
 */
function unsubSecret(): string {
  const s = process.env.NEXTAUTH_SECRET;
  if (!s) throw new Error("NEXTAUTH_SECRET is not configured");
  return s;
}

export interface Unsubscribe {
  url: string;
  headers: Record<string, string>;
}

/** Throws without a signing key or, in production, a public address: no email goes out without a link that works. */
export function unsubscribeFor(person: {
  recipient: string;
  orgId: string;
  /** An `EmailSend`, for the campaign's numbers. */
  sendId?: string;
  /** A `ColdRecipient`. */
  cri?: string;
}): Unsubscribe {
  if (process.env.NODE_ENV === "production" && !process.env.PUBLIC_GATEWAY_URL && !process.env.APP_URL) {
    throw new Error("PUBLIC_GATEWAY_URL / APP_URL is not configured");
  }
  const url = `${UNSUB_BASE}?t=${encodeURIComponent(jwt.sign(person, unsubSecret()))}`;
  return {
    url,
    headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

/** Ends what the customer's HTML left open: inside it, the footer after it would not be seen. */
export const CLOSE_OPEN_TAGS = "<!-- --></style></title></textarea>";

/**
 * For the end of a campaign's or automation's HTML. The postal address is still
 * missing (CAL-140). lib/optOut.ts knows the wording from quoted emails.
 */
export function marketingFooter({ url }: Unsubscribe): string {
  return `
${CLOSE_OPEN_TAGS}<div style="margin-top:24px;padding-top:16px;border-top:1px solid #eee;font-family:Arial,sans-serif;font-size:12px;color:#888;">
  <p style="margin:0;">Don't want these? <a href="${url}" style="color:#888;">Unsubscribe</a>.</p>
</div>`;
}
