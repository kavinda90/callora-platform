/**
 * Email Marketing routes — ported from backend/src/routes/emailMarketing.ts.
 *
 *   /api/email-marketing/campaigns       — DRAFT → SCHEDULED → SENDING → SENT
 *   /api/email-marketing/lists           — recipient lists + members + CSV import
 *   /api/email-marketing/templates       — reusable HTML templates
 *   /api/email-marketing/automations     — trigger-based drip sequences
 *
 * All endpoints are tenant-authenticated and org-scoped.
 */
import express, { Request, Response, NextFunction } from "express";
import multer from "multer";
import { parse as parseCsv } from "fast-csv";
import { Readable } from "node:stream";
import { z } from "zod";
import { prisma, meterAndCharge, isOrgBlocked, isOrgClosed, QuotaExceededError, reportError } from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";
import { validateBody } from "../lib/validate.js";
import { writeAuditLog } from "../lib/audit.js";
import { emailCampaignQueue } from "../lib/queue.js";
import { validateAutomationSequence, type AutomationStep } from "./emailMarketing/automationSchema.js";
import { renderMergeTags, renderSubject, buildMergeContext, MAX_SUBJECT } from "../lib/mergeTags.js";
import { MAYBE_SENT, sendEmail, isSuppressed } from "../lib/email.js";
import { outcomeOf } from "../lib/emailClaim.js";
import { assertColdEmailSpendCap, releaseColdEmailSpend } from "../lib/coldEmailBilling.js";
import type { Tx } from "../lib/emailClaim.js";
import { orgRateLimit } from "../middleware/orgRateLimit.js";
import { campaignsUnavailable } from "../middleware/campaignsUnavailable.js";
import { ownsSenderAddress } from "../lib/senderAddress.js";
import { EMAIL_AUTOMATIONS_ENABLED } from "../lib/marketingSwitches.js";
import { dispatchJobId, type DispatchJobData } from "../lib/campaignJob.js";
import { within } from "../lib/within.js";
import { pauseEmailCampaign } from "../lib/pauseBlockedOrgs.js";
import { pauseReason } from "../lib/pauseReason.js";
import { plainAddress, publicContext } from "../lib/automationContext.js";
import { describeVendorError } from "../lib/vendorError.js";

// Per-org rate limit on the send-campaign endpoint.
const emailSendLimiter = orgRateLimit({
  name: "email-marketing-send",
  points: 3,
  duration: 60,
});
const testSendLimiter = orgRateLimit({
  name: "email-marketing-test-send",
  points: 10,
  duration: 60,
  message: "You've sent several test emails in a row. Please try again in a minute.",
});

const router = express.Router();
router.use(authenticate);

// =====================================================================
// Helpers
// =====================================================================

const cursorPaging = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

function pageQuery(req: Request) {
  return cursorPaging.parse({
    cursor: req.query.cursor,
    limit: req.query.limit ?? 50,
  });
}

function emailLower(s: string): string {
  return s.trim().toLowerCase();
}

// =====================================================================
// Campaigns
// =====================================================================

/** A hundred of these are built at once (workers/emailCampaignWorker.ts). */
const MAX_BODY = 500_000;

const campaignCreateSchema = z.object({
  name: z.string().min(1).max(200),
  subject: z.string().min(1).max(998),
  previewText: z.string().max(500).nullish(),
  htmlBody: z.string().min(1).max(MAX_BODY),
  textBody: z.string().max(MAX_BODY).nullish(),
  fromName: z.string().min(1).max(200),
  fromEmail: z.string().email().max(320),
  replyTo: z.string().email().max(320).nullish(),
  listIds: z.array(z.string()).max(100).default([]),
});

const campaignUpdateSchema = campaignCreateSchema.partial();

/** A list never holds the emails themselves: a page of them could use up the memory. */
const CAMPAIGN_IN_LIST = {
  id: true, organizationId: true, name: true, subject: true, previewText: true, status: true,
  scheduledAt: true, sentAt: true, fromName: true, fromEmail: true, replyTo: true,
  totalRecipients: true, totalSent: true, totalDelivered: true, totalOpened: true, totalClicked: true,
  totalBounced: true, totalUnsubscribed: true, totalComplained: true,
  createdById: true, createdAt: true, updatedAt: true,
} as const;
const TEMPLATE_IN_LIST = {
  id: true, name: true, subject: true, category: true, isDefault: true, createdAt: true, updatedAt: true,
} as const;

/** For the audit log, which is also read as a list: that a long text changed, not the text. */
function forAudit(change: Record<string, unknown>): Record<string, unknown> {
  const long = ["htmlBody", "textBody", "sequence"];
  return Object.fromEntries(Object.entries(change).map(([key, value]) => [key, long.includes(key) ? "changed" : value]));
}

const SENDER_NOT_YOURS = {
  error: "from_domain_not_registered",
  message: "Add and verify this email address's domain under Cold email, Domains first.",
};
const SENDER_NOT_VERIFIED = {
  error: "from_domain_not_verified",
  message: "The domain of this campaign's from address isn't verified yet, or its sending is paused.",
};

router.post(
  "/campaigns",
  validateBody(campaignCreateSchema),
  async (req: Request, res: Response) => {
    const { organizationId, userId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof campaignCreateSchema>;

    try {
      if (!(await ownsSenderAddress(organizationId, body.fromEmail, { verified: false }))) {
        return res.status(400).json(SENDER_NOT_YOURS);
      }
      if (body.listIds.length) {
        const lists = await prisma.emailRecipientList.findMany({
          where: { id: { in: body.listIds }, organizationId, deletedAt: null },
          select: { id: true },
        });
        if (lists.length !== body.listIds.length) {
          return res.status(400).json({ error: "invalid_list_ids" });
        }
      }

      const campaign = await prisma.emailCampaign.create({
        data: {
          organizationId,
          createdById: userId,
          name: body.name,
          subject: body.subject,
          previewText: body.previewText ?? null,
          htmlBody: body.htmlBody,
          textBody: body.textBody ?? null,
          fromName: body.fromName,
          fromEmail: body.fromEmail,
          replyTo: body.replyTo ?? null,
          recipientLists: body.listIds.length
            ? { create: body.listIds.map((listId) => ({ listId })) }
            : undefined,
        },
      });

      await writeAuditLog(req, "EMAIL_CAMPAIGN_CREATE", "EmailCampaign", campaign.id, {
        name: campaign.name,
      });
      res.status(201).json(campaign);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

router.get("/campaigns", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const status = (req.query.status as string | undefined) || undefined;
  const { cursor, limit } = pageQuery(req);
  try {
    const items = await prisma.emailCampaign.findMany({
      where: { organizationId, deletedAt: null, ...(status ? { status: status as any } : {}) },
      select: CAMPAIGN_IN_LIST,
      orderBy: { createdAt: "desc" },
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    res.json({
      items: page,
      nextCursor: hasMore ? page[page.length - 1].id : null,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/campaigns/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const campaign = await prisma.emailCampaign.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
      include: { recipientLists: { where: { list: { organizationId } }, include: { list: true } } },
    });
    if (!campaign) return res.status(404).json({ error: "not_found" });
    res.json({ ...campaign, pausedReason: await pauseReason("EmailCampaign", campaign) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.patch(
  "/campaigns/:id",
  validateBody(campaignUpdateSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof campaignUpdateSchema>;

    try {
      const existing = await prisma.emailCampaign.findFirst({
        where: { id: req.params.id, organizationId, deletedAt: null },
      });
      if (!existing) return res.status(404).json({ error: "not_found" });
      if (existing.status === "SENDING" || existing.status === "SENT") {
        return res
          .status(409)
          .json({ error: "campaign_locked", message: `Cannot edit a ${existing.status} campaign` });
      }
      if (
        body.fromEmail !== undefined &&
        !(await ownsSenderAddress(organizationId, body.fromEmail, { verified: false }))
      ) {
        return res.status(400).json(SENDER_NOT_YOURS);
      }
      const { listIds, ...rest } = body;
      if (listIds?.length) {
        const own = await prisma.emailRecipientList.count({
          where: { id: { in: listIds }, organizationId, deletedAt: null },
        });
        if (own !== new Set(listIds).size) {
          return res.status(404).json({ error: "not_found" });
        }
      }
      const updated = await prisma.emailCampaign.update({
        where: { id: existing.id },
        data: {
          ...rest,
          ...(listIds !== undefined
            ? {
                recipientLists: {
                  deleteMany: {},
                  create: listIds.map((listId) => ({ listId })),
                },
              }
            : {}),
        },
      });
      await writeAuditLog(req, "EMAIL_CAMPAIGN_UPDATE", "EmailCampaign", updated.id, forAudit(rest));
      res.json(updated);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

router.delete("/campaigns/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const existing = await prisma.emailCampaign.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
    });
    if (!existing) return res.status(404).json({ error: "not_found" });
    if (!["DRAFT", "SCHEDULED", "PAUSED"].includes(existing.status)) {
      return res
        .status(409)
        .json({ error: "delete_forbidden", message: `Cannot delete a ${existing.status} campaign` });
    }
    await prisma.emailCampaign.update({
      where: { id: existing.id },
      data: { deletedAt: new Date() },
    });
    await writeAuditLog(req, "EMAIL_CAMPAIGN_DELETE", "EmailCampaign", existing.id);
    res.status(204).end();
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

async function snapshotRecipientCount(campaignId: string, organizationId: string): Promise<number> {
  const lists = await prisma.emailCampaignList.findMany({
    where: { campaignId, list: { organizationId, deletedAt: null } },
    select: { listId: true },
  });
  if (!lists.length) return 0;
  const result = await prisma.emailRecipientListMember.groupBy({
    by: ["email"],
    where: {
      listId: { in: lists.map((l: { listId: string }) => l.listId) },
      list: { organizationId, deletedAt: null },
      unsubscribedAt: null,
    },
  });
  return result.length;
}

const QUEUE_TIMEOUT_MS = 5_000;

/**
 * A campaign as send, schedule, pause and resume see it: the organisation's own
 * and not deleted.
 */
const findOwnCampaign = (id: string, organizationId: string) =>
  prisma.emailCampaign.findFirst({
    where: { id, organizationId, deletedAt: null },
    include: { recipientLists: { where: { list: { organizationId, deletedAt: null } } } },
  });

/**
 * Changes a campaign that is still as it was read, so that of two clicks only one
 * does anything. False if it changed in between.
 */
async function changeCampaign(
  campaign: { id: string; organizationId: string; status: string; scheduledAt?: Date | null },
  data: Record<string, unknown>,
): Promise<boolean> {
  const { count } = await prisma.emailCampaign.updateMany({
    where: {
      id: campaign.id,
      organizationId: campaign.organizationId,
      status: campaign.status as never,
      scheduledAt: campaign.scheduledAt ?? null,
      deletedAt: null,
    },
    data,
  });
  return count === 1;
}

/** False if the job couldn't be queued: the campaign is then paused, to be resumed. */
async function queueDispatch(data: DispatchJobData, status: "SENDING" | "SCHEDULED"): Promise<boolean> {
  try {
    await within(
      emailCampaignQueue.add("dispatch", data, {
        jobId: dispatchJobId(data),
        delay: data.scheduledAt === undefined ? undefined : Math.max(data.scheduledAt - Date.now(), 0),
        removeOnComplete: true,
        removeOnFail: true,
      }),
      QUEUE_TIMEOUT_MS,
    );
    return true;
  } catch (err) {
    console.error("[email-marketing] campaign not queued:", describeVendorError(err));
    await pauseEmailCampaign(data.organizationId, data.campaignId, [status], "WORK_PAUSED_EMAIL_JOB_LOST");
    return false;
  }
}

const QUEUE_UNAVAILABLE = {
  error: "queue_unavailable",
  explanation: "The campaign couldn't be started, so it is paused. Resume it in a few minutes.",
};

function campaignFailed(res: Response, what: string, err: unknown): void {
  console.error(`[email-marketing] ${what} failed:`, describeVendorError(err));
  res.status(500).json({ error: "internal_error" });
}

router.post("/campaigns/:id/send", campaignsUnavailable, emailSendLimiter, async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const campaign = await findOwnCampaign(req.params.id, organizationId);
    if (!campaign) return res.status(404).json({ error: "not_found" });
    if (!(campaign.status === "DRAFT" || campaign.status === "SCHEDULED" || campaign.status === "PAUSED")) {
      return res.status(409).json({ error: "invalid_status", status: campaign.status });
    }
    if (!(await ownsSenderAddress(organizationId, campaign.fromEmail, { verified: true }))) {
      return res.status(400).json(SENDER_NOT_VERIFIED);
    }
    if (!campaign.recipientLists.length) {
      return res.status(400).json({ error: "no_lists" });
    }
    const totalRecipients = await snapshotRecipientCount(campaign.id, organizationId);
    if (!totalRecipients) {
      return res.status(400).json({ error: "no_recipients" });
    }

    // Sending now clears the date, so that the job of a schedule does nothing.
    const data = { status: "SENDING", totalRecipients, sentAt: new Date(), scheduledAt: null };
    if (!(await changeCampaign(campaign, data))) {
      return res.status(409).json({ error: "invalid_status" });
    }
    if (!(await queueDispatch({ campaignId: campaign.id, organizationId, run: Date.now() }, "SENDING"))) {
      return res.status(503).json(QUEUE_UNAVAILABLE);
    }
    await writeAuditLog(req, "EMAIL_CAMPAIGN_SEND", "EmailCampaign", campaign.id, {
      totalRecipients,
    });
    res.json(await prisma.emailCampaign.findFirst({ where: { id: campaign.id, organizationId, deletedAt: null } }));
  } catch (err) {
    campaignFailed(res, "send", err);
  }
});

router.post(
  "/campaigns/:id/schedule",
  campaignsUnavailable,
  validateBody(z.object({ scheduledAt: z.string().datetime() })),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const scheduledAt = new Date(req.body.scheduledAt);
    if (scheduledAt.getTime() <= Date.now()) {
      return res.status(400).json({ error: "scheduled_at_in_past" });
    }
    try {
      const campaign = await findOwnCampaign(req.params.id, organizationId);
      if (!campaign) return res.status(404).json({ error: "not_found" });
      // The same date again is a second click.
      if (
        !(campaign.status === "DRAFT" || campaign.status === "SCHEDULED") ||
        (campaign.status === "SCHEDULED" && campaign.scheduledAt?.getTime() === scheduledAt.getTime())
      ) {
        return res.status(409).json({ error: "invalid_status", status: campaign.status });
      }
      if (!(await ownsSenderAddress(organizationId, campaign.fromEmail, { verified: true }))) {
        return res.status(400).json(SENDER_NOT_VERIFIED);
      }
      if (!(await changeCampaign(campaign, { status: "SCHEDULED", scheduledAt }))) {
        return res.status(409).json({ error: "invalid_status" });
      }
      const at = scheduledAt.getTime();
      if (!(await queueDispatch({ campaignId: campaign.id, organizationId, run: at, scheduledAt: at }, "SCHEDULED"))) {
        return res.status(503).json(QUEUE_UNAVAILABLE);
      }
      await writeAuditLog(req, "EMAIL_CAMPAIGN_SCHEDULE", "EmailCampaign", campaign.id, {
        scheduledAt: scheduledAt.toISOString(),
      });
      res.json(await prisma.emailCampaign.findFirst({ where: { id: campaign.id, organizationId, deletedAt: null } }));
    } catch (err) {
      campaignFailed(res, "schedule", err);
    }
  }
);

router.post("/campaigns/:id/pause", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const campaign = await findOwnCampaign(req.params.id, organizationId);
    if (!campaign) return res.status(404).json({ error: "not_found" });
    if (campaign.status !== "SENDING") {
      return res.status(409).json({ error: "invalid_status", status: campaign.status });
    }
    // Only while still sending: a pause must not reopen a campaign just finished.
    if (!(await changeCampaign(campaign, { status: "PAUSED" }))) {
      return res.status(409).json({ error: "invalid_status" });
    }
    await writeAuditLog(req, "EMAIL_CAMPAIGN_PAUSE", "EmailCampaign", campaign.id);
    res.json(await prisma.emailCampaign.findFirst({ where: { id: campaign.id, organizationId, deletedAt: null } }));
  } catch (err) {
    campaignFailed(res, "pause", err);
  }
});

router.post("/campaigns/:id/resume", campaignsUnavailable, async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const campaign = await findOwnCampaign(req.params.id, organizationId);
    if (!campaign) return res.status(404).json({ error: "not_found" });
    if (campaign.status !== "PAUSED") {
      return res.status(409).json({ error: "invalid_status", status: campaign.status });
    }
    // A date still ahead is kept: resuming doesn't send early.
    const ahead = campaign.scheduledAt && campaign.scheduledAt.getTime() > Date.now() ? campaign.scheduledAt.getTime() : undefined;
    const status = ahead === undefined ? "SENDING" : "SCHEDULED";
    if (!(await changeCampaign(campaign, { status }))) {
      return res.status(409).json({ error: "invalid_status" });
    }
    const job = { campaignId: campaign.id, organizationId, run: ahead ?? Date.now(), scheduledAt: ahead };
    if (!(await queueDispatch(job, status))) {
      return res.status(503).json(QUEUE_UNAVAILABLE);
    }
    await writeAuditLog(req, "EMAIL_CAMPAIGN_RESUME", "EmailCampaign", campaign.id);
    res.json(await prisma.emailCampaign.findFirst({ where: { id: campaign.id, organizationId, deletedAt: null } }));
  } catch (err) {
    campaignFailed(res, "resume", err);
  }
});

/** Why a test send was refused. The wizard shows `message` to the customer. */
const TEST_SEND_REFUSALS = {
  invalid_address: [400, "Enter a valid email address."],
  not_found: [404, "This campaign no longer exists."],
  recipient_not_in_organization: [400, "Test emails can only go to the email address of someone on your team."],
  recipient_suppressed: [409, "This address has unsubscribed or is blocked from our email, so no test was sent."],
  account_blocked: [402, "Your account can't send email right now, so check your billing page."],
  spend_cap_reached: [402, "You've reached your spending limit, so no test was sent."],
  email_quota_exceeded: [429, "Your plan has no emails left this month, or you have no active plan."],
} as const;

function refuseTestSend(res: Response, error: keyof typeof TEST_SEND_REFUSALS): void {
  const [status, message] = TEST_SEND_REFUSALS[error];
  res.status(status).json({ error, message });
}

const testSendSchema = z.object({ testRecipient: z.string().email() });

async function logTestSend(data: {
  organizationId: string;
  recipient: string;
  subject: string;
  status: "SENT" | "FAILED" | "SUPPRESSED" | "UNKNOWN";
  error?: string;
}): Promise<void> {
  try {
    await prisma.emailLog.create({
      data: { ...data, template: "campaign_test", providerMessageId: null },
    });
  } catch (err) {
    // Must not change the answer: an email that left must not be sent again.
    console.error("[email-marketing] EmailLog write failed:", { name: (err as Error)?.name });
  }
}

// Goes only to the organisation's own users, so it works while campaigns are
// switched off (CAL-126). Every check below must pass before anything is sent.
router.post("/campaigns/:id/test-send", testSendLimiter, async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const input = testSendSchema.safeParse(req.body);
    if (!input.success) return refuseTestSend(res, "invalid_address");

    const campaign = await prisma.emailCampaign.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
    });
    if (!campaign) return refuseTestSend(res, "not_found");

    // Compared here: a case-insensitive filter in the database treats `_` as a wildcard.
    const typed = input.data.testRecipient.toLowerCase();
    // Only confirmed addresses, so nobody can add a stranger to the team and mail them.
    const users = await prisma.user.findMany({
      where: { organizationId, emailVerified: true },
      select: { email: true },
    });
    const recipient = users.find((u: { email: string }) => u.email.toLowerCase() === typed)?.email;
    if (!recipient) return refuseTestSend(res, "recipient_not_in_organization");

    const ctx = buildMergeContext({
      email: recipient,
      contact: { businessName: "Test Recipient", email: recipient },
    });
    const subject = `[TEST] ${renderSubject(campaign.subject, ctx)}`;
    const html = renderMergeTags(campaign.htmlBody, ctx);
    const log = { organizationId, recipient, subject };

    const suppression = await isSuppressed(recipient, organizationId);
    if (suppression.suppressed) {
      // Nothing is stored for an organisation being deleted (CAL-070).
      if (!(await isOrgClosed(organizationId))) {
        await logTestSend({ ...log, status: "SUPPRESSED", error: `suppressed:${suppression.reason}` });
      }
      return refuseTestSend(res, "recipient_suppressed");
    }

    if (await isOrgBlocked(organizationId)) return refuseTestSend(res, "account_blocked");

    const cap = await assertColdEmailSpendCap(organizationId);
    if (!cap.ok) return refuseTestSend(res, "spend_cap_reached");

    try {
      await meterAndCharge(organizationId, "EMAIL", 1);
    } catch (err) {
      await releaseColdEmailSpend(organizationId, cap);
      if (!(err instanceof QuotaExceededError)) throw err;
      return refuseTestSend(res, err.blocked ? "account_blocked" : "email_quota_exceeded");
    }

    // As for campaign and automation sends, the unit stays used if the send fails.
    let configured = true;
    try {
      configured = await sendEmail({ to: recipient, subject, html });
      if (!configured) throw new Error("SMTP is not configured");
    } catch (err) {
      // The reservation doesn't, if the email certainly didn't go out (CAL-222).
      if (!configured || outcomeOf(err).kind === "refused") await releaseColdEmailSpend(organizationId, cap);
      if (configured && outcomeOf(err).kind === "unknown") {
        await logTestSend({ ...log, status: "UNKNOWN", error: "result_unknown" });
        return res.status(502).json({ error: "result_unknown", explanation: MAYBE_SENT });
      }
      await logTestSend({ ...log, status: "FAILED", error: (err as Error)?.message });
      throw err;
    }
    await logTestSend({ ...log, status: "SENT" });
    await writeAuditLog(req, "EMAIL_CAMPAIGN_TEST_SEND", "EmailCampaign", campaign.id, {
      testRecipient: recipient,
    });
    res.json({ ok: true });
  } catch (err) {
    console.error("[email-marketing] test send failed:", { name: (err as Error)?.name });
    res.status(500).json({ error: "internal_error" });
  }
});

router.get("/campaigns/:id/analytics", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const campaign = await prisma.emailCampaign.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
    });
    if (!campaign) return res.status(404).json({ error: "not_found" });

    const sent = Math.max(campaign.totalSent, 1);
    const openRate = campaign.totalOpened / sent;
    const clickRate = campaign.totalClicked / sent;
    const bounceRate = campaign.totalBounced / sent;
    const unsubRate = campaign.totalUnsubscribed / sent;
    const complaintRate = campaign.totalComplained / sent;

    // May have gone out: never mailed again by this campaign.
    const unknown = await prisma.emailSend.count({
      where: { campaignId: campaign.id, organizationId, status: "UNKNOWN" },
    });

    const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const opensRaw: Array<{ d: Date; c: bigint }> = await prisma.$queryRaw`
      SELECT DATE_TRUNC('day', "openedAt") AS d, COUNT(*)::bigint AS c
      FROM "EmailSend"
      WHERE "campaignId" = ${campaign.id}
        AND "openedAt" IS NOT NULL
        AND "openedAt" >= ${since}
      GROUP BY 1
      ORDER BY 1 ASC
    `;
    const dailyOpensTrend = opensRaw.map((r) => ({
      date: r.d.toISOString().slice(0, 10),
      opens: Number(r.c),
    }));

    res.json({
      campaignId: campaign.id,
      totals: {
        recipients: campaign.totalRecipients,
        sent: campaign.totalSent,
        delivered: campaign.totalDelivered,
        opened: campaign.totalOpened,
        clicked: campaign.totalClicked,
        bounced: campaign.totalBounced,
        unsubscribed: campaign.totalUnsubscribed,
        complained: campaign.totalComplained,
        unknown,
      },
      openRate,
      clickRate,
      bounceRate,
      unsubRate,
      complaintRate,
      dailyOpensTrend,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/campaigns/:id/recipients", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const status = (req.query.status as string | undefined) || undefined;
  const { cursor, limit } = pageQuery(req);
  try {
    const campaign = await prisma.emailCampaign.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
      select: { id: true },
    });
    if (!campaign) return res.status(404).json({ error: "not_found" });

    const items = await prisma.emailSend.findMany({
      where: {
        campaignId: campaign.id,
        organizationId,
        ...(status ? { status: status as any } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        email: true,
        status: true,
        sentAt: true,
        deliveredAt: true,
        openedAt: true,
        clickedAt: true,
        bouncedAt: true,
        unsubscribedAt: true,
        complainedAt: true,
        errorMessage: true,
      },
    });
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    res.json({
      items: page,
      nextCursor: hasMore ? page[page.length - 1].id : null,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================================
// Lists
// =====================================================================

const listCreateSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).nullish(),
});

router.post(
  "/lists",
  validateBody(listCreateSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    try {
      const list = await prisma.emailRecipientList.create({
        data: {
          organizationId,
          name: req.body.name,
          description: req.body.description ?? null,
        },
      });
      await writeAuditLog(req, "EMAIL_LIST_CREATE", "EmailRecipientList", list.id, {
        name: list.name,
      });
      res.status(201).json(list);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

router.get("/lists", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { cursor, limit } = pageQuery(req);
  try {
    const items = await prisma.emailRecipientList.findMany({
      where: { organizationId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    res.json({ items: page, nextCursor: hasMore ? page[page.length - 1].id : null });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/lists/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const list = await prisma.emailRecipientList.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
    });
    if (!list) return res.status(404).json({ error: "not_found" });
    res.json(list);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.patch(
  "/lists/:id",
  validateBody(listCreateSchema.partial()),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    try {
      const result = await prisma.emailRecipientList.updateMany({
        where: { id: req.params.id, organizationId, deletedAt: null },
        data: req.body,
      });
      if (!result.count) return res.status(404).json({ error: "not_found" });
      await writeAuditLog(req, "EMAIL_LIST_UPDATE", "EmailRecipientList", req.params.id, req.body);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

router.delete("/lists/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const result = await prisma.emailRecipientList.updateMany({
      where: { id: req.params.id, organizationId, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    if (!result.count) return res.status(404).json({ error: "not_found" });
    await writeAuditLog(req, "EMAIL_LIST_DELETE", "EmailRecipientList", req.params.id);
    res.status(204).end();
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

const MAX_CSV_ROWS = 10_000;

// Each one is a few queries. As many as one file may hold.
const addMembersSchema = z.union([
  z.object({ contactIds: z.array(z.string()).min(1).max(MAX_CSV_ROWS) }),
  z.object({
    emails: z.array(z.string().email()).min(1).max(MAX_CSV_ROWS),
  }),
]);

router.post(
  "/lists/:id/contacts",
  validateBody(addMembersSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    try {
      const list = await prisma.emailRecipientList.findFirst({
        where: { id: req.params.id, organizationId, deletedAt: null },
      });
      if (!list) return res.status(404).json({ error: "not_found" });

      const body = req.body as z.infer<typeof addMembersSchema>;
      let inserted = 0;
      let skipped = 0;

      const upsertOne = async (
        email: string,
        contactId: string | null,
        source: "MANUAL" | "API" | "CSV_IMPORT" | "CAMPAIGN"
      ) => {
        try {
          const sup = await prisma.emailSuppression.findFirst({
            where: { email, OR: [{ organizationId }, { organizationId: null }] },
          });
          if (sup) {
            skipped++;
            return;
          }
          const r = await prisma.emailRecipientListMember.upsert({
            where: { listId_email: { listId: list.id, email } },
            update: {},
            create: { listId: list.id, email, contactId, source },
          });
          if (r) inserted++;
        } catch {
          skipped++;
        }
      };

      if ("contactIds" in body) {
        const contacts = await prisma.contact.findMany({
          where: { id: { in: body.contactIds }, organizationId, email: { not: null } },
          select: { id: true, email: true },
        });
        for (const c of contacts) {
          if (!c.email) continue;
          await upsertOne(emailLower(c.email), c.id, "MANUAL");
        }
        skipped += body.contactIds.length - contacts.length;
      } else {
        for (const e of body.emails) {
          await upsertOne(emailLower(e), null, "API");
        }
      }

      const memberCount = await prisma.emailRecipientListMember.count({
        where: { listId: list.id, unsubscribedAt: null },
      });
      await prisma.emailRecipientList.update({
        where: { id: list.id },
        data: { memberCount },
      });
      await writeAuditLog(req, "EMAIL_LIST_ADD_MEMBERS", "EmailRecipientList", list.id, {
        inserted,
        skipped,
      });
      res.json({ inserted, skipped, memberCount });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

router.get("/lists/:id/members", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { cursor, limit } = pageQuery(req);
  try {
    const list = await prisma.emailRecipientList.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
      select: { id: true },
    });
    if (!list) return res.status(404).json({ error: "not_found" });
    const items = await prisma.emailRecipientListMember.findMany({
      where: { listId: list.id },
      orderBy: { subscribedAt: "desc" },
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        email: true,
        source: true,
        subscribedAt: true,
        unsubscribedAt: true,
      },
    });
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    res.json({ items: page, nextCursor: hasMore ? page[page.length - 1].id : null });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.delete(
  "/lists/:id/contacts/:memberId",
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    try {
      const list = await prisma.emailRecipientList.findFirst({
        where: { id: req.params.id, organizationId, deletedAt: null },
      });
      if (!list) return res.status(404).json({ error: "not_found" });
      const result = await prisma.emailRecipientListMember.deleteMany({
        where: { id: req.params.memberId, listId: list.id },
      });
      if (!result.count) return res.status(404).json({ error: "not_found" });
      const memberCount = await prisma.emailRecipientListMember.count({
        where: { listId: list.id, unsubscribedAt: null },
      });
      await prisma.emailRecipientList.update({
        where: { id: list.id },
        data: { memberCount },
      });
      await writeAuditLog(req, "EMAIL_LIST_REMOVE_MEMBER", "EmailRecipientList", list.id, {
        memberId: req.params.memberId,
      });
      res.status(204).end();
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 } });

router.post(
  "/lists/:id/import",
  upload.single("file"),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    if (!req.file) return res.status(400).json({ error: "missing_file" });
    if (!/\.csv$/i.test(req.file.originalname || "")) {
      return res.status(400).json({ error: "invalid_file_type" });
    }
    try {
      const list = await prisma.emailRecipientList.findFirst({
        where: { id: req.params.id, organizationId, deletedAt: null },
      });
      if (!list) return res.status(404).json({ error: "not_found" });

      const rowSchema = z.object({
        email: z.string().email(),
        firstName: z.string().max(200).optional(),
        lastName: z.string().max(200).optional(),
        source: z.string().max(40).optional(),
      });

      const rows: Array<z.infer<typeof rowSchema>> = [];
      const errors: string[] = [];
      let rowIndex = 0;
      let aborted: { kind: string } | null = null;

      await new Promise<void>((resolve) => {
        const parser = parseCsv({ headers: true, ignoreEmpty: true, trim: true });
        parser.on("data", (row: Record<string, string>) => {
          rowIndex++;
          if (rowIndex > MAX_CSV_ROWS) {
            if (!aborted) {
              aborted = { kind: "CSV_ROW_LIMIT_EXCEEDED" };
              parser.end();
            }
            return;
          }
          const r = rowSchema.safeParse(row);
          if (!r.success) {
            errors.push(`row ${rowIndex}: ${r.error.issues[0].message}`);
            return;
          }
          rows.push(r.data);
        });
        parser.on("end", () => resolve());
        parser.on("error", (e) => {
          errors.push(`parser: ${e.message}`);
          resolve();
        });
        Readable.from(req.file!.buffer).pipe(parser);
      });

      if (aborted) return res.status(400).json({ error: "row_limit_exceeded", limit: MAX_CSV_ROWS });

      const distinctEmails = Array.from(new Set(rows.map((r) => emailLower(r.email))));
      const suppressed = new Set(
        (
          await prisma.emailSuppression.findMany({
            where: {
              email: { in: distinctEmails },
              OR: [{ organizationId }, { organizationId: null }],
            },
            select: { email: true },
          })
        ).map((s: { email: string }) => s.email)
      );

      let inserted = 0;
      let skipped = 0;
      for (const r of rows) {
        const email = emailLower(r.email);
        if (suppressed.has(email)) {
          skipped++;
          continue;
        }
        try {
          await prisma.emailRecipientListMember.upsert({
            where: { listId_email: { listId: list.id, email } },
            update: {},
            create: { listId: list.id, email, source: "CSV_IMPORT" },
          });
          inserted++;
        } catch {
          skipped++;
        }
      }
      const memberCount = await prisma.emailRecipientListMember.count({
        where: { listId: list.id, unsubscribedAt: null },
      });
      await prisma.emailRecipientList.update({
        where: { id: list.id },
        data: { memberCount },
      });
      await writeAuditLog(req, "EMAIL_LIST_CSV_IMPORT", "EmailRecipientList", list.id, {
        inserted,
        skipped,
        errors: errors.length,
      });
      res.json({ inserted, skipped, errors });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

// =====================================================================
// Templates
// =====================================================================

const templateSchema = z.object({
  name: z.string().min(1).max(200),
  subject: z.string().min(1).max(MAX_SUBJECT),
  htmlBody: z.string().min(1).max(MAX_BODY),
  textBody: z.string().max(MAX_BODY).nullish(),
  category: z.string().max(80).nullish(),
  isDefault: z.boolean().optional(),
});

router.post(
  "/templates",
  validateBody(templateSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    try {
      const t = await prisma.emailTemplate.create({
        data: { ...req.body, organizationId },
      });
      await writeAuditLog(req, "EMAIL_TEMPLATE_CREATE", "EmailTemplate", t.id, { name: t.name });
      res.status(201).json(t);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

router.get("/templates", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const items = await prisma.emailTemplate.findMany({
      where: { organizationId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      select: TEMPLATE_IN_LIST,
    });
    res.json({ items });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/templates/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const template = await prisma.emailTemplate.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
    });
    if (!template) return res.status(404).json({ error: "not_found" });
    res.json(template);
  } catch (err) {
    campaignFailed(res, "read template", err);
  }
});

router.patch(
  "/templates/:id",
  validateBody(templateSchema.partial()),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    try {
      const result = await prisma.emailTemplate.updateMany({
        where: { id: req.params.id, organizationId, deletedAt: null },
        data: req.body,
      });
      if (!result.count) return res.status(404).json({ error: "not_found" });
      await writeAuditLog(req, "EMAIL_TEMPLATE_UPDATE", "EmailTemplate", req.params.id, forAudit(req.body));
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

router.delete("/templates/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const result = await prisma.emailTemplate.updateMany({
      where: { id: req.params.id, organizationId, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    if (!result.count) return res.status(404).json({ error: "not_found" });
    await writeAuditLog(req, "EMAIL_TEMPLATE_DELETE", "EmailTemplate", req.params.id);
    res.status(204).end();
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================================
// Automations
// =====================================================================

const automationSchema = z.object({
  name: z.string().min(1).max(200),
  trigger: z.enum(["LEAD_QUALIFIED", "DEAL_WON", "CONTACT_CREATED", "CAMPAIGN_COMPLETE"]),
  active: z.boolean().optional(),
  sequence: z.array(z.any()).min(1),
});

/** True when every template the sequence sends is the organisation's own (CAL-103). */
async function ownsTemplates(organizationId: string, sequence: unknown[]): Promise<boolean> {
  const ids = new Set(
    (sequence as AutomationStep[]).flatMap((s) => (s.kind === "SEND_EMAIL" ? [s.templateId] : [])),
  );
  if (!ids.size) return true;
  const own = await prisma.emailTemplate.count({
    where: { id: { in: [...ids] }, organizationId, deletedAt: null },
  });
  return own === ids.size;
}

const AUTOMATIONS_UNAVAILABLE = {
  error: "email_automations_unavailable",
  explanation: "Email automations aren't available yet.",
};

/** Goes after `validateBody`. Switching off, drafts and editing still work. */
function refuseSwitchingOn(req: Request, res: Response, next: NextFunction): void {
  if (!EMAIL_AUTOMATIONS_ENABLED && req.body.active === true) {
    res.status(409).json(AUTOMATIONS_UNAVAILABLE);
    return;
  }
  next();
}

router.post(
  "/automations",
  validateBody(automationSchema),
  refuseSwitchingOn,
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const issue = validateAutomationSequence(req.body.sequence);
    if (issue) return res.status(400).json({ error: "invalid_sequence", message: issue });
    try {
      if (!(await ownsTemplates(organizationId, req.body.sequence))) {
        return res.status(404).json({ error: "not_found" });
      }
      const a = await prisma.emailAutomation.create({
        data: {
          organizationId,
          name: req.body.name,
          trigger: req.body.trigger,
          active: req.body.active ?? false,
          sequence: req.body.sequence,
        },
      });
      await writeAuditLog(req, "EMAIL_AUTOMATION_CREATE", "EmailAutomation", a.id, {
        trigger: a.trigger,
      });
      res.status(201).json(a);
    } catch (err) {
      campaignFailed(res, "create automation", err);
    }
  }
);

/** Addresses listed per automation. */
const UNKNOWN_PEOPLE = 20;

router.get("/automations", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const items = await prisma.emailAutomation.findMany({
      where: { organizationId, deletedAt: null },
      orderBy: { createdAt: "desc" },
    });
    // One query for all of them: per automation and status, the count and the
    // newest 20 runs.
    const runs: Array<{ automationId: string; status: string; email: string | null; total: number }> =
      await prisma.$queryRaw`
      SELECT "automationId", "status", "email", "total" FROM (
        SELECT "automationId", "status", "context"->>'email' AS "email",
          (count(*) OVER (PARTITION BY "automationId", "status"))::int AS "total",
          row_number() OVER (PARTITION BY "automationId", "status" ORDER BY "triggeredAt" DESC, "id" DESC) AS "n"
        FROM "EmailAutomationRun"
        WHERE "organizationId" = ${organizationId} AND "status" IN ('UNKNOWN', 'FAILED')
      ) r
      WHERE "n" <= ${UNKNOWN_PEOPLE}
      ORDER BY "n"`;
    // Different addresses still due an email. A deleted contact's run gets none.
    const partway: Array<{ automationId: string; total: number }> = await prisma.$queryRaw`
      SELECT "automationId", (count(DISTINCT lower("context"->>'email')))::int AS "total"
      FROM "EmailAutomationRun"
      WHERE "organizationId" = ${organizationId} AND "status" = 'RUNNING'
        AND ("contactId" IS NOT NULL OR "context"->>'contactId' IS NULL)
      GROUP BY "automationId"`;
    res.json({
      available: EMAIL_AUTOMATIONS_ENABLED,
      items: items.map((a: { id: string }) => {
        const unknown = runs.filter((r) => r.automationId === a.id && r.status === "UNKNOWN");
        return {
          ...a,
          unknownCount: unknown[0]?.total ?? 0,
          unknownPeople: [...new Set(unknown.flatMap((r) => (r.email ? [r.email] : [])))],
          failedCount: runs.find((r) => r.automationId === a.id && r.status === "FAILED")?.total ?? 0,
          partwayCount: partway.find((r) => r.automationId === a.id)?.total ?? 0,
        };
      }),
    });
  } catch (err) {
    campaignFailed(res, "list automations", err);
  }
});

/** Steps can't change under people partway through: thrown to undo the whole change. */
class AutomationInUseError extends Error {}

/**
 * Null if the organisation has no such automation. Switching off stops its unsent
 * emails in the same transaction. The first write locks the automation's row, so
 * that no run can be added meanwhile (`enqueueAutomationRun`).
 */
async function changeAutomation(
  organizationId: string,
  id: string,
  data: Partial<z.infer<typeof automationSchema>>,
): Promise<{ stoppedRuns?: number } | null> {
  return prisma.$transaction(
    async (tx: Tx) => {
      const { count } = await tx.emailAutomation.updateMany({
        where: { id, organizationId, deletedAt: null },
        data,
      });
      if (!count) return null;
      const runs = { automationId: id, organizationId };
      // PAUSED too, so that resuming can't bring them back (D-020).
      const stopped =
        data.active === false
          ? await tx.emailAutomationRun.updateMany({
              where: { ...runs, status: { in: ["RUNNING", "PAUSED"] } },
              data: { status: "CANCELED" },
            })
          : undefined;
      // A run knows its steps by their place: moving them would repeat an email.
      if (data.sequence !== undefined && (await tx.emailAutomationRun.count({ where: { ...runs, status: "RUNNING" } }))) {
        throw new AutomationInUseError();
      }
      return { stoppedRuns: stopped?.count };
    },
    // Turning off a large automation changes all its runs at once.
    { timeout: 30_000 },
  );
}

router.patch(
  "/automations/:id",
  validateBody(automationSchema.partial()),
  refuseSwitchingOn,
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    if (req.body.sequence !== undefined) {
      const issue = validateAutomationSequence(req.body.sequence);
      if (issue) return res.status(400).json({ error: "invalid_sequence", message: issue });
    }
    try {
      if (req.body.sequence !== undefined && !(await ownsTemplates(organizationId, req.body.sequence))) {
        return res.status(404).json({ error: "not_found" });
      }
      const changed = await changeAutomation(organizationId, req.params.id, req.body);
      if (!changed) return res.status(404).json({ error: "not_found" });
      await writeAuditLog(req, "EMAIL_AUTOMATION_UPDATE", "EmailAutomation", req.params.id, {
        ...forAudit(req.body),
        ...changed,
      });
      res.json({ ok: true });
    } catch (err) {
      if (err instanceof AutomationInUseError) {
        return res.status(409).json({
          error: "automation_in_use",
          explanation: "People are partway through this automation, so its steps can't change. Create a new one instead.",
        });
      }
      campaignFailed(res, "update automation", err);
    }
  }
);

router.patch(
  "/automations/:id/activate",
  validateBody(z.object({ active: z.boolean() })),
  refuseSwitchingOn,
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    try {
      const changed = await changeAutomation(organizationId, req.params.id, { active: req.body.active });
      if (!changed) return res.status(404).json({ error: "not_found" });
      await writeAuditLog(req, "EMAIL_AUTOMATION_TOGGLE", "EmailAutomation", req.params.id, {
        active: req.body.active,
        ...changed,
      });
      res.json({ ok: true });
    } catch (err) {
      campaignFailed(res, "toggle automation", err);
    }
  }
);

// =====================================================================
// Trigger helper — used by leads/deals/contacts routes + campaign worker.
// =====================================================================

export async function enqueueAutomationRun(
  organizationId: string,
  trigger: "LEAD_QUALIFIED" | "DEAL_WON" | "CONTACT_CREATED" | "CAMPAIGN_COMPLETE",
  ctx: { contactId?: string | null; email?: string | null; data?: Record<string, unknown> }
): Promise<void> {
  if (!EMAIL_AUTOMATIONS_ENABLED) return;
  const automations = await prisma.emailAutomation.findMany({
    where: { organizationId, trigger, active: true, deletedAt: null },
  });
  if (!automations.length) return;
  const email = plainAddress(ctx.email);
  if (!email) {
    console.warn(`[email-marketing] automation trigger ${trigger}: no usable address, no run`);
    return;
  }
  for (const a of automations) {
    try {
      await prisma.$transaction(async (tx: Tx) => {
        // Waits for a switch-off under way and then sees it, so that no run slips past.
        const on = await tx.$queryRaw<unknown[]>`
          SELECT "id" FROM "EmailAutomation"
          WHERE "id" = ${a.id} AND "organizationId" = ${organizationId} AND "active" AND "deletedAt" IS NULL
          FOR SHARE`;
        if (!on.length) return;
        // Nothing is queued: the timer picks the run up (CAL-169).
        await tx.emailAutomationRun.create({
          data: {
            organizationId,
            automationId: a.id,
            contactId: ctx.contactId ?? null,
            currentStep: 0,
            status: "RUNNING",
            context: {
              ...(publicContext(ctx.data) as Record<string, string | number | boolean>),
              // After the trigger's data, which can't replace them.
              email,
              contactId: ctx.contactId ?? null,
              _next: { at: Date.now(), tries: 0 },
            },
          },
        });
        // Longer than a switch-off may take, which this waits for.
      }, { timeout: 35_000 });
    } catch (err) {
      // The other automations still get theirs.
      reportError("job", "notification-service", err);
    }
  }
}

export default router;
