import { Router } from "express";
import { MAYBE_SENT, sendEmail } from "../lib/email.js";
import { outcomeOf } from "../lib/emailClaim.js";
import { meterAndCharge, QuotaExceededError, prisma, isOrgClosed, describeVendorError } from "@callora/shared";
import { welcomeEmail } from "../emails/welcome.js";
import { callBackEmail } from "../emails/callBack.js";
import { qualifiedLeadEmail } from "../emails/qualifiedLead.js";
import { trialExpiryEmail } from "../emails/trialExpiry.js";
import { passwordResetEmail } from "../emails/passwordReset.js";
import { verifyEmail } from "../emails/verifyEmail.js";
import { teamInvitationEmail } from "../emails/teamInvitation.js";
import { dunningEmail, type DunningEmailKey } from "../emails/dunning.js";
import { paymentFailedEmail } from "../emails/paymentFailed.js";
import { weeklyCoachingEmail } from "../emails/weeklyCoaching.js";
import { OPTIONAL_TEMPLATES, optionalEmail } from "../lib/ownEmails.js";

const router = Router();

type Rendered = { subject: string; html: string };

const templates: Record<string, (data: any) => Rendered> = {
  // data: { name: string, orgName: string, trialEndDate?: string | Date | null }
  welcome: (data) =>
    welcomeEmail(
      data?.name ?? "",
      data?.orgName ?? "",
      data?.trialEndDate ? new Date(data.trialEndDate) : null
    ),
  // data: { adminName, lead: { businessName, phone, interestScore }, campaignName, leadUrl, calledAt? }
  qualifiedLead: (data) =>
    qualifiedLeadEmail(
      data?.adminName ?? "",
      {
        businessName: data?.lead?.businessName ?? "",
        phone: data?.lead?.phone ?? "",
        interestScore: Number(data?.lead?.interestScore ?? 0),
      },
      data?.campaignName ?? "",
      data?.leadUrl ?? "",
      data?.calledAt ? new Date(data.calledAt) : null
    ),
  // data: { adminName, businessName, phone, reason, tasksUrl }
  callBack: (data) =>
    callBackEmail({
      adminName: data?.adminName ?? "",
      businessName: data?.businessName ?? "",
      phone: data?.phone ?? "",
      reason: data?.reason ?? "",
      tasksUrl: data?.tasksUrl ?? "",
    }),
  // data: { name, daysLeft, upgradeUrl }
  trialExpiry: (data) =>
    trialExpiryEmail(
      data?.name ?? "",
      Number(data?.daysLeft ?? 0),
      data?.upgradeUrl ?? ""
    ),
  // data: { name, resetUrl }
  passwordReset: (data) =>
    passwordResetEmail(data?.name ?? "", data?.resetUrl ?? ""),
  // data: { verifyUrl }
  verifyEmail: (data) => verifyEmail({ verifyUrl: data?.verifyUrl ?? "" }),
  // data: { inviterEmail, acceptUrl }
  teamInvitation: (data) => teamInvitationEmail({ inviterEmail: data?.inviterEmail ?? "", acceptUrl: data?.acceptUrl ?? "" }),
  // Wave F5 — weekly coaching digest. data shape matches weeklyCoachingEmail input.
  weeklyCoaching: (data) => weeklyCoachingEmail(data ?? {}),
  // data: { name, billingUrl }
  paymentFailed: (data) => paymentFailedEmail(data?.name ?? "", data?.billingUrl ?? ""),
  // data: { key: DunningEmailKey, name, billingUrl, amountFormatted? }
  dunning: (data) =>
    dunningEmail((data?.key ?? "DUNNING_DAY_0_FAILED") as DunningEmailKey, {
      name: data?.name ?? "",
      billingUrl: data?.billingUrl ?? "",
      amountFormatted: data?.amountFormatted,
    }),
};

/**
 * CAL-136: email about a payment the customer owes us. The monthly allowance
 * neither stops it nor counts it.
 */
const PAYMENT_TEMPLATES = new Set(["dunning", "paymentFailed"]);

router.get("/templates", (_req, res) => {
  res.json({ templates: Object.keys(templates) });
});

/**
 * POST /internal/send-email
 *
 * Body: { template, to, data, organizationId?, required? }
 *
 * Phase 1 wrap-up Task 3: when `organizationId` is provided we count the
 * send as an EMAIL of the organisation. The plan's limit doesn't refuse it (CAL-261):
 * a quota failure below means that there is no subscription.
 *   - `required: true` → quota failure → 429 with QUOTA_EXCEEDED; nothing sent.
 *   - `required: false` (default for tenant-bound) → quota failure → log
 *     a QUOTA_EXCEEDED EmailLog row and return 200 ok:true,skipped:true.
 *   - Payment reminders → no meter (CAL-136).
 *   - No `organizationId` → platform-level email, skip the meter.
 *
 * CAL-124: sent for an overdue, suspended or cancelled organisation too.
 *
 * CAL-070: nothing is sent for an organisation that is being deleted:
 * 409 ORG_CLOSED when `required`, else 200 ok:true,skipped:true. No EmailLog row.
 *
 * CAL-217: optional emails aren't sent to someone who unsubscribed from them:
 * 409 UNSUBSCRIBED when `required`, else 200 ok:true,skipped:true.
 *
 * CAL-163: 502 EMAIL_RESULT_UNKNOWN when the email may have been sent, such as
 * after a timeout. Don't send it again without a look.
 *
 * CAL-158: 503 EMAIL_NOT_CONFIGURED when SMTP isn't set up, so nobody takes the
 * email for sent.
 */
router.post("/send-email", async (req, res) => {
  const { template, to, data, organizationId, required } = req.body ?? {};
  if (!template || !to) {
    return res.status(400).json({ error: "template and to are required" });
  }
  // Own names only: `templates["constructor"]` would return `data` itself as
  // the email, so any text could be sent from our address (CAL-131).
  if (typeof template !== "string" || !Object.prototype.hasOwnProperty.call(templates, template)) {
    return res.status(400).json({ error: "unknown template" });
  }
  const fn = templates[template];

  const orgId: string | null = typeof organizationId === "string" ? organizationId : null;
  const { subject, html } = fn(data ?? {});
  let email: { html: string; headers?: Record<string, string> } = { html };

  // Checked here as well as in the meter: a meter failure below lets a passive
  // email through, and its quota branch would store the address (CAL-070).
  if (orgId) {
    let closed: boolean;
    try {
      closed = await isOrgClosed(orgId);
    } catch (err) {
      console.error("[notification-service] organisation lookup failed:", (err as Error)?.name);
      return res.status(500).json({ error: "Failed to send email" });
    }
    if (closed) {
      if (required) return res.status(409).json({ error: "ORG_CLOSED" });
      return res.json({ ok: true, skipped: true, reason: "ORG_CLOSED" });
    }
  }

  // Before the quota: an email that isn't sent doesn't count (CAL-217).
  if (OPTIONAL_TEMPLATES.has(template)) {
    try {
      const optional = await optionalEmail(String(to), html);
      if (!optional) {
        if (required) return res.status(409).json({ error: "UNSUBSCRIBED" });
        return res.json({ ok: true, skipped: true, reason: "UNSUBSCRIBED" });
      }
      email = optional;
    } catch (err) {
      console.error("[notification-service] unsubscribe check failed:", (err as Error)?.name);
      return res.status(500).json({ error: "Failed to send email" });
    }
  }

  // Quota gate (only for tenant-bound).
  if (orgId && !PAYMENT_TEMPLATES.has(template)) {
    try {
      // Our own email to the customer: a blocked organisation must still get
      // its password, dunning and operator mail (CAL-124).
      await meterAndCharge(orgId, "EMAIL", 1, { evenIfBlocked: true });
    } catch (err: any) {
      const isQuota =
        err instanceof QuotaExceededError || err?.name === "QuotaExceededError";
      if (isQuota) {
        try {
          await prisma.emailLog.create({
            data: {
              organizationId: orgId,
              recipient: to,
              subject,
              template,
              status: "QUOTA_EXCEEDED",
              providerMessageId: null,
              error: err.message,
            },
          });
        } catch (logErr) {
          console.error("[notification-service] EmailLog write failed:", describeVendorError(logErr));
        }
        if (required) {
          return res.status(429).json({
            error: "EMAIL_QUOTA_EXCEEDED",
            kind: "EMAIL",
            current: err.current,
            limit: err.limit,
          });
        }
        return res.json({ ok: true, skipped: true, reason: "QUOTA_EXCEEDED" });
      }
      // Non-quota meter failure: required → 500, passive → continue.
      if (required) {
        console.error("[notification-service] meter failure:", describeVendorError(err));
        return res.status(500).json({ error: "Failed to meter email" });
      }
      console.error("[notification-service] meter failure (continuing):", describeVendorError(err));
    }
  }

  try {
    if (!(await sendEmail({ to, subject, ...email }))) {
      return res.status(503).json({ error: "EMAIL_NOT_CONFIGURED" });
    }
    res.json({ ok: true });
  } catch (error) {
    console.error("[notification-service] send-email error:", describeVendorError(error));
    if (outcomeOf(error).kind === "unknown") {
      return res.status(502).json({ error: "EMAIL_RESULT_UNKNOWN", explanation: MAYBE_SENT });
    }
    res.status(500).json({ error: 'Failed to send email' });
  }
});

export default router;
