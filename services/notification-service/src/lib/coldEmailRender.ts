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
 * `signTrackingHash` and `signClickHash` produce short HMACs tied to SEND-id so /track endpoints
 * can reject forged URLs.
 */

import crypto from "node:crypto";
import { renderMergeTags, renderSubject } from "./mergeTags.js";
import { CLOSE_OPEN_TAGS, unsubscribeFor, UNSUB_BASE } from "./unsubscribe.js";

const PUBLIC_BASE =
  process.env.PUBLIC_GATEWAY_URL || process.env.APP_URL || "http://localhost:4000";
const TRACK_BASE = `${PUBLIC_BASE.replace(/\/$/, "")}/api/cold-email/track`;

/** Tracking-URL HMAC key. Never defaulted: a public key would let anyone forge opens/clicks. (CAL-019) */
export function trackSecret(): string {
  const s = process.env.COLD_EMAIL_TRACK_SECRET || process.env.NEXTAUTH_SECRET;
  if (!s) throw new Error("COLD_EMAIL_TRACK_SECRET / NEXTAUTH_SECRET is not configured");
  return s;
}

const hmac = (text: string, length: number) =>
  crypto.createHmac("sha256", trackSecret()).update(text).digest("hex").slice(0, length);

/** False too without a key. */
function verified(expected: () => string, hash: string): boolean {
  try {
    return crypto.timingSafeEqual(Buffer.from(expected()), Buffer.from(hash));
  } catch {
    return false;
  }
}

/** Of an open. */
export const signTrackingHash = (sendId: string) => hmac(sendId, 16);
export const verifyTrackingHash = (sendId: string, hash: string) => verified(() => signTrackingHash(sendId), hash);

/** Of a click: with the target, or anyone could point our link at their own page (CAL-057). */
export const signClickHash = (sendId: string, target: string) => hmac(JSON.stringify(["click", sendId, target]), 32);
export const verifyClickHash = (sendId: string, target: string, hash: string) =>
  verified(() => signClickHash(sendId, target), hash);

/** Tracked, and followed from a click. */
export const isWebLink = (url: string) => /^https?:\/\//i.test(url);

const ENTITIES: Record<string, string> = { amp: "&", "#38": "&", "#x26": "&", quot: '"', "#39": "'", lt: "<", gt: ">" };

const HREF_RE = /href\s*=\s*"([^"]+)"/gi;

function rewriteLinks(html: string, sendId: string): string {
  return html.replace(HREF_RE, (full, value: string) => {
    // As a browser reads it: in HTML an address has `&amp;` for `&`.
    const url = value
      .replace(/[\t\r\n]/g, "")
      .trim()
      .replace(/&(amp|#0*38|#x0*26|quot|#0*39|lt|gt);/gi, (_e, name: string) => ENTITIES[name.toLowerCase().replace(/^(#x?)0+/, "$1")]);
    if (!isWebLink(url) || url.startsWith(TRACK_BASE) || url.startsWith(UNSUB_BASE)) return full;
    // `'` too: the link may stand inside a single-quoted attribute.
    const target = encodeURIComponent(url).replace(/'/g, "%27");
    return `href="${TRACK_BASE}/click/${sendId}/${signClickHash(sendId, url)}?u=${target}"`;
  });
}

function trackingPixel(sendId: string): string {
  const hash = signTrackingHash(sendId);
  const url = `${TRACK_BASE}/open/${sendId}/${hash}.gif`;
  return `<img src="${url}" alt="" width="1" height="1" style="display:block;border:0;width:1px;height:1px" />`;
}

function unsubFooter(link: string, fromName: string): string {
  return `
${CLOSE_OPEN_TAGS}<div style="margin-top:24px;padding-top:16px;border-top:1px solid #eee;font-family:Arial,sans-serif;font-size:12px;color:#888;">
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

  const { url, headers } = unsubscribeFor({
    recipient: args.recipientEmail,
    orgId: args.organizationId,
    cri: args.recipientId,
  });
  body += unsubFooter(url, args.fromName);
  body = rewriteLinks(body, args.sendId);
  if (!args.isFirstStep) {
    body += trackingPixel(args.sendId);
  }

  const text = args.textBodyTemplate
    ? renderMergeTags(args.textBodyTemplate, ctx)
    : undefined;

  return { subject, html: body, text, headers };
}

export { TRACK_BASE, UNSUB_BASE };
