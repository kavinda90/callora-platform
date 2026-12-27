/**
 * Cold-email render pipeline.
 *
 * Given a step + recipient + sender, produces the final HTML payload that
 * gets handed to Resend. Responsibilities:
 *   1. Merge-tag substitution via existing `renderMergeTags`
 *   2. Click rewrite — every <a href> wrapped in /api/cold-email/track/click/...
 *   3. Tracking pixel injected (skipped on step 0 to avoid spam-folder hint)
 *   4. Unsubscribe footer with One-Click JWT link
 *   5. Sender signature appended
 *
 * The `List-Unsubscribe` and `List-Unsubscribe-Post` headers are returned
 * separately so the send worker can pass them through to Resend.
 *
 * `signTrackingHash` produces a short HMAC tied to SEND-id so /track endpoints
 * can reject forged URLs.
 */

import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { renderMergeTags, renderSubject } from "./mergeTags.js";

const PUBLIC_BASE =
  process.env.PUBLIC_GATEWAY_URL || process.env.APP_URL || "http://localhost:4000";
const TRACK_BASE = `${PUBLIC_BASE.replace(/\/$/, "")}/api/cold-email/track`;
const UNSUB_BASE = `${PUBLIC_BASE.replace(/\/$/, "")}/api/email/unsubscribe`;

/** Tracking-URL HMAC key. Never defaulted: a public key would let anyone forge opens/clicks. (CAL-019) */
export function trackSecret(): string {
  const s = process.env.COLD_EMAIL_TRACK_SECRET || process.env.NEXTAUTH_SECRET;
  if (!s) throw new Error("COLD_EMAIL_TRACK_SECRET / NEXTAUTH_SECRET is not configured");
  return s;
}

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

export function signTrackingHash(sendId: string): string {
  return crypto
    .createHmac("sha256", trackSecret())
    .update(sendId)
    .digest("hex")
    .slice(0, 16);
}

export function verifyTrackingHash(sendId: string, hash: string): boolean {
  let expected: string;
  try {
    expected = signTrackingHash(sendId);
  } catch {
    return false; // misconfigured: fail closed
  }
  if (expected.length !== hash.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(hash));
  } catch {
    return false;
  }
}

function signUnsubToken(args: {
  recipient: string;
  orgId: string;
  recipientId: string;
}): string {
  return jwt.sign(
    {
      recipient: args.recipient,
      orgId: args.orgId,
      sendId: undefined,
      // We pass the cold ColdRecipient id as `cri` so the public endpoint can
      // mark the recipient UNSUBSCRIBED (the existing endpoint also handles
      // the suppression upsert generically).
      cri: args.recipientId,
    },
    unsubSecret(),
  );
}

const HREF_RE = /href\s*=\s*"([^"]+)"/gi;

function rewriteLinks(html: string, sendId: string): string {
  const hash = signTrackingHash(sendId);
  return html.replace(HREF_RE, (full, url: string) => {
    if (
      !url ||
      url.startsWith("mailto:") ||
      url.startsWith("tel:") ||
      url.startsWith("#") ||
      url.startsWith(TRACK_BASE) ||
      url.startsWith(UNSUB_BASE)
    ) {
      return full;
    }
    const wrapped = `${TRACK_BASE}/click/${sendId}/${hash}?u=${encodeURIComponent(url)}`;
    return `href="${wrapped}"`;
  });
}

function trackingPixel(sendId: string): string {
  const hash = signTrackingHash(sendId);
  const url = `${TRACK_BASE}/open/${sendId}/${hash}.gif`;
  return `<img src="${url}" alt="" width="1" height="1" style="display:block;border:0;width:1px;height:1px" />`;
}

function unsubFooter(token: string, fromName: string): string {
  const link = `${UNSUB_BASE}?t=${encodeURIComponent(token)}`;
  return `
<div style="margin-top:24px;padding-top:16px;border-top:1px solid #eee;font-family:Arial,sans-serif;font-size:12px;color:#888;">
  <p style="margin:0 0 6px 0;">Sent by ${fromName}.</p>
  <p style="margin:0;">Don't want these? <a href="${link}" style="color:#888;">Unsubscribe</a>.</p>
  <p style="margin:6px 0 0 0;">Callora — Redot Global, 25 Outreach Way, Wilmington, DE 19801</p>
</div>`;
}

export interface RenderArgs {
  sendId: string;
  recipientId: string;
  recipientEmail: string;
  organizationId: string;
  fromName: string;
  signatureHtml: string | null;
  subjectTemplate: string;
  bodyTemplate: string;
  textBodyTemplate: string | null;
  vars: Record<string, unknown>;
  isFirstStep: boolean;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text?: string;
  headers: Record<string, string>;
}

export function renderColdEmail(args: RenderArgs): RenderedEmail {
  const ctx: Record<string, unknown> = {
    email: args.recipientEmail,
    ...args.vars,
  };

  const subject = renderSubject(args.subjectTemplate, ctx);
  let body = renderMergeTags(args.bodyTemplate, ctx);

  if (args.signatureHtml) {
    body += `\n${args.signatureHtml}`;
  }

  const unsubToken = signUnsubToken({
    recipient: args.recipientEmail,
    orgId: args.organizationId,
    recipientId: args.recipientId,
  });
  body += unsubFooter(unsubToken, args.fromName);
  body = rewriteLinks(body, args.sendId);
  if (!args.isFirstStep) {
    body += trackingPixel(args.sendId);
  }

  const headers: Record<string, string> = {
    "List-Unsubscribe": `<${UNSUB_BASE}?t=${encodeURIComponent(unsubToken)}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };

  const text = args.textBodyTemplate
    ? renderMergeTags(args.textBodyTemplate, ctx)
    : undefined;

  return { subject, html: body, text, headers };
}

export { TRACK_BASE, UNSUB_BASE };
