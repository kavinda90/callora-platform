import nodemailer, { type Transporter } from "nodemailer";
import {
  prisma,
  meterAndCharge,
  isOrgClosed,
  isOrgBlocked,
  QuotaExceededError,
} from "@callora/shared";
import { describeVendorError } from "./vendorError.js";

const FROM =
  process.env.EMAIL_FROM ??
  process.env.SMTP_FROM ??
  "Callora <noreply@callora.ai>";
const APP_URL = process.env.APP_URL ?? "http://localhost:3000";

export const LOGO_DARK = "https://ik.imagekit.io/z85ct1wzn/callora-logo-dark.png";
export const LOGO_LIGHT = "https://ik.imagekit.io/z85ct1wzn/callora-logo-light.png";
export const LOGO_ICON = "https://ik.imagekit.io/z85ct1wzn/callora-logo-icon.png";

export { FROM, APP_URL };

let _transporter: Transporter | null = null;
function getTransporter(): Transporter | null {
  if (_transporter) return _transporter;
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT ?? 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host) return null;
  _transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: user && pass ? { user, pass } : undefined,
    // Nodemailer waits up to ten minutes by default (CAL-158).
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 15_000,
  });
  return _transporter;
}

/** False when nothing was sent because SMTP isn't configured. */
export async function sendEmail(args: {
  to: string;
  subject: string;
  html: string;
}): Promise<boolean> {
  const { to, subject, html } = args;
  try {
    const transporter = getTransporter();
    if (!transporter) {
      console.warn("[email] Skipped — SMTP_HOST is not set");
      return false;
    }
    const info = await transporter.sendMail({ from: FROM, to, subject, html });
    console.log(`[email] Sent id=${info.messageId}`);
    return true;
  } catch (err) {
    // The error's text can hold the recipient's address.
    console.error("[email] Send failed:", describeVendorError(err));
    throw err;
  }
}

/**
 * Tenant-scoped suppression check used by email-marketing/automation workers.
 */
export async function isSuppressed(
  email: string,
  orgId: string | null
): Promise<{ suppressed: boolean; reason?: string }> {
  const lowered = email.toLowerCase();
  const row = await prisma.emailSuppression.findFirst({
    where: {
      email: lowered,
      OR: [{ organizationId: orgId ?? undefined }, { organizationId: null }],
    },
    orderBy: { createdAt: "desc" },
  });
  if (!row) return { suppressed: false };
  return { suppressed: true, reason: row.reason };
}

/** A check before a send couldn't be run. Nothing was sent; try again later. */
export class SendCheckError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "SendCheckError";
  }
}

export async function sendCheck<T extends PromiseLike<unknown>>(check: T): Promise<Awaited<T>> {
  try {
    return await check;
  } catch (err) {
    throw new SendCheckError(err);
  }
}

interface SendTenantEmailOptions {
  organizationId?: string;
  template?: string;
  required?: boolean;
}

/**
 * Tenant-scoped send used by automation/campaign workers. Mirrors the
 * legacy backend `sendEmail(to, subject, html, options)` signature:
 *  - Organisation being deleted: send and store nothing (CAL-070).
 *  - A check that can't be run (deletion, suppression, meter): send nothing
 *    and throw `SendCheckError` (CAL-054).
 *  - Pre-send suppression check; on hit, write EmailLog + return.
 *  - Pre-send EMAIL quota check; on miss, write EmailLog + return (or
 *    throw if `required`).
 *  - Organisation blocked: always throw, and write no EmailLog row, so the
 *    caller doesn't take it for sent (CAL-124).
 *  - Sends via SMTP and writes a SENT/FAILED EmailLog row.
 */
export async function sendTenantEmail(
  to: string,
  subject: string,
  html: string,
  options: SendTenantEmailOptions = {}
): Promise<void> {
  const { organizationId, template, required = false } = options;

  if (organizationId && (await sendCheck(isOrgClosed(organizationId)))) {
    if (required) throw new QuotaExceededError("EMAIL", 0, 0, 1);
    return;
  }

  // Suppression gate.
  const sup = await sendCheck(isSuppressed(to, organizationId ?? null));
  if (sup.suppressed) {
    try {
      await prisma.emailLog.create({
        data: {
          organizationId: organizationId ?? null,
          recipient: to,
          subject,
          template: template ?? null,
          status: "SUPPRESSED",
          providerMessageId: null,
          error: `suppressed:${sup.reason}`,
        },
      });
    } catch (err) {
      console.error("[email] EmailLog write failed:", describeVendorError(err));
    }
    return;
  }

  // Quota gate.
  if (organizationId) {
    try {
      await meterAndCharge(organizationId, "EMAIL", 1);
    } catch (err: any) {
      const quota =
        err instanceof QuotaExceededError || err?.name === "QuotaExceededError";
      if (quota) {
        if (err.blocked) throw err;
        try {
          await prisma.emailLog.create({
            data: {
              organizationId,
              recipient: to,
              subject,
              template: template ?? null,
              status: "QUOTA_EXCEEDED",
              providerMessageId: null,
              error: err.message,
            },
          });
        } catch (logErr) {
          console.error("[email] EmailLog write failed:", describeVendorError(logErr));
        }
        if (required) throw err;
        return;
      }
      // The meter may not have got as far as the status (CAL-124).
      if (await sendCheck(isOrgBlocked(organizationId))) {
        throw new QuotaExceededError("EMAIL", 0, 0, 1, true);
      }
      throw new SendCheckError(err);
    }
  }

  // Send.
  let providerMessageId: string | null = null;
  let status: "SENT" | "FAILED" = "FAILED";
  let errorMsg: string | null = null;
  try {
    const transporter = getTransporter();
    if (!transporter) {
      console.warn("[email] Skipped — SMTP_HOST is not set");
      return;
    }
    const info = await transporter.sendMail({ from: FROM, to, subject, html });
    providerMessageId = info.messageId ?? null;
    status = "SENT";
  } catch (err: any) {
    errorMsg = err?.message ?? String(err);
    if (required) throw err;
  } finally {
    try {
      await prisma.emailLog.create({
        data: {
          organizationId: organizationId ?? null,
          recipient: to,
          subject,
          template: template ?? null,
          status,
          providerMessageId,
          error: errorMsg,
        },
      });
    } catch (logErr) {
      console.error("[email] EmailLog write failed:", describeVendorError(logErr));
    }
  }
}
