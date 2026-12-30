import express, { Request, Response } from "express";
import {
  CUSTOMER_CALL_FIELDS,
  customerCall,
  prisma,
  assertWithinQuota,
  recordUsage,
  QuotaError,
  reportError,
  parsePhone,
  phoneKey,
  PHONE_NOT_CALLABLE,
  PHONE_PROBLEMS,
  internalHeaders,
  refusalAnswer,
  reserveSpend,
  serverError,
  onTrialMoney,
  TRIAL_LIMITS,
  trialUsage,
} from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";
import {
  RUN_RESERVATION_CENTS,
  startable,
  startCampaignRun,
} from "../lib/campaignRun.js";
import { dueFollowUps, runFollowUps, type FollowUpProgress } from "../lib/followUpRun.js";
import { writeAuditLog } from "../lib/audit.js";
import { callQueue } from "../lib/queue.js";
import { stopReason } from "../lib/stopReason.js";

const router = express.Router();

const LEAD_SERVICE_URL = process.env.LEAD_SERVICE_URL!;
const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL!;

const MAX_REFUSED_LISTED = 100;

/**
 * The text a lead's number is stored as: ten digits for North America, `+` and
 * the country code elsewhere, or where ten digits alone can't be called (CAL-173). Only a number that needs no interpreting is
 * imported (CAL-097); otherwise the reason, for the customer.
 */
function importedPhone(raw: unknown): { phone: string } | { reason: string } {
  // A JSON client may send the digits as a number.
  const parsed = parsePhone(typeof raw === "number" ? String(raw) : raw);
  if ("problem" in parsed) return { reason: PHONE_PROBLEMS[parsed.problem] };
  if (!parsed.callable) return { reason: PHONE_NOT_CALLABLE };
  // No country code but North America's starts with 1.
  const short = parsed.e164[1] === "1" ? parsePhone(parsed.national) : null;
  return { phone: short && "callable" in short && short.callable ? parsed.national : parsed.e164 };
}

router.use(authenticate);

// GET /campaigns
router.get("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const campaigns = await prisma.campaign.findMany({
      where: { organizationId },
      orderBy: { createdAt: "desc" },
      // Only their own: a link stored before CAL-103 can name another customer's (CAL-120).
      include: { _count: { select: { leads: { where: { organizationId } } } } },
    });
    res.json(campaigns);
  } catch (error) {
    serverError(res, error);
  }
});

// POST /campaigns
router.post("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { name, prompt, type } = req.body;
  // Such names are the app's own: demo calls and outreach use them (CAL-100).
  if (typeof name === "string" && name.trim().startsWith("__")) {
    return res.status(400).json({ error: "invalid_name", explanation: "A campaign's name can't start with two underscores." });
  }

  try {
    const campaign = await prisma.campaign.create({
      data: {
        name,
        type: type || "AI",
        prompt: prompt || null,
        organizationId,
        status: "DRAFT",
      },
    });
    await writeAuditLog(req, "CAMPAIGN_CREATE", "Campaign", campaign.id);
    res.status(201).json(campaign);
  } catch (error) {
    serverError(res, error);
  }
});

/** The same limits as the settings form. */
const FOLLOWUP_LIMITS = {
  maxRetryAttempts: [0, 10],
  retryDelayHours: [1, 168],
  followUpDelayDays: [1, 90],
} as const;

// PATCH /campaigns/:id/followup-settings
router.patch("/:id/followup-settings", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const settings: Partial<Record<keyof typeof FOLLOWUP_LIMITS, number>> = {};
  for (const [name, [min, max]] of Object.entries(FOLLOWUP_LIMITS)) {
    const given: unknown = req.body?.[name];
    if (given === undefined) continue;
    if (!Number.isInteger(given) || (given as number) < min || (given as number) > max) {
      return res.status(400).json({ error: `${name} must be a whole number from ${min} to ${max}` });
    }
    settings[name as keyof typeof FOLLOWUP_LIMITS] = given as number;
  }

  try {
    const campaign = await prisma.campaign.findUnique({
      where: { id: req.params.id, organizationId },
    });
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });

    const updated = await prisma.campaign.update({
      where: { id: req.params.id },
      data: settings,
      select: {
        id: true,
        name: true,
        maxRetryAttempts: true,
        retryDelayHours: true,
        followUpDelayDays: true,
      },
    });

    const fields = Object.keys(settings);
    if (fields.length) await writeAuditLog(req, "CAMPAIGN_UPDATE", "Campaign", campaign.id, { fields });
    res.json(updated);
  } catch (error) {
    serverError(res, error);
  }
});

// GET /campaigns/:id
router.get("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const campaign = await prisma.campaign.findUnique({
      where: { id: req.params.id, organizationId },
      include: {
        leads: {
          where: { organizationId },
          orderBy: { interestScore: "desc" },
          include: { calls: { select: CUSTOMER_CALL_FIELDS } },
        },
      },
    });
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });
    // CAL-081: when the lead's current attempt may have reached them.
    const unknown = await prisma.contactAttempt.findMany({
      where: { organizationId, campaignId: campaign.id, channel: "CALL", state: "UNKNOWN" },
      select: { stepKey: true, claimedAt: true },
    });
    const since = new Map<string, Date>(
      unknown.map((a: { stepKey: string; claimedAt: Date }) => [a.stepKey, a.claimedAt]),
    );
    res.json({
      ...campaign,
      stopReason: await stopReason(campaign),
      leads: campaign.leads.map((lead: (typeof campaign.leads)[number]) => ({
        ...lead,
        calls: lead.calls.map(customerCall),
        unknownSince: since.get(`lead:${lead.id}:${lead.callAttempts}`)?.toISOString() ?? null,
      })),
    });
  } catch (error) {
    serverError(res, error);
  }
});

// POST /campaigns/:id/import  — manual CSV upload
router.post("/:id/import", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const campaignId = req.params.id;
  const { leads } = req.body as {
    leads: {
      phone?: string;
      name?: string;
      number?: string;
      company?: string;
      designation?: string;
      discussionArea?: string;
    }[];
  };

  if (!Array.isArray(leads) || leads.length === 0) {
    return res.status(400).json({ error: "No leads provided" });
  }

  try {
    const campaign = await prisma.campaign.findUnique({
      where: { id: campaignId, organizationId },
    });
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });

    // `row` counts the rows sent, from 1. Never the number itself.
    const refused: { row: number; reason: string }[] = [];
    let refusedCount = 0;

    const { count, running } = await prisma.$transaction(async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => {
      const rows: { businessName: string; phone: string; notes: string | null }[] = [];
      // Compared as numbers, not as text (CAL-198).
      const saved: { phone: string | null }[] = await tx.lead.findMany({
        where: { campaignId, organizationId },
        select: { phone: true },
      });
      const known = new Set(saved.map((l) => l.phone && phoneKey(l.phone)));
      for (const [index, row] of leads.entries()) {
        const read = importedPhone(row?.phone ?? row?.number);
        if ("reason" in read) {
          refusedCount++;
          if (refused.length < MAX_REFUSED_LISTED) refused.push({ row: index + 1, reason: read.reason });
          continue;
        }
        const { phone } = read;

        const businessName = (row.name || row.company || "").trim() || "Unknown";

        const key = phoneKey(phone);
        if (known.has(key)) continue;
        known.add(key);

        const notes = [
          row.designation ? `Designation: ${row.designation}` : null,
          row.discussionArea ? `Discussion: ${row.discussionArea}` : null,
        ]
          .filter(Boolean)
          .join(" | ");

        rows.push({ businessName, phone, notes: notes || null });
      }

      // In one go: a query per row runs out of the transaction's time.
      if (rows.length > 0) {
        await tx.lead.createMany({
          data: rows.map((row) => ({ ...row, campaignId, organizationId, status: "NEW" as const })),
        });
      }

      if (rows.length === 0) return { count: 0, running: false };
      // A running campaign goes on with the leads it was started with. The new ones
      // aren't among them: they wait for the next Start (CAL-184).
      const ready = await tx.campaign.updateMany({
        where: { id: campaignId, organizationId, status: { notIn: ["RUNNING", "CALLING"] } },
        data: { status: "READY" },
      });
      return { count: rows.length, running: ready.count === 0 };
    });

    res.json({ success: true, count, running, refused, refusedCount });
  } catch (error: any) {
    // Not the error's text: it can quote the query.
    console.error("[campaigns] import failed:", error?.name, error?.code);
    res.status(500).json({ error: "Could not import the leads" });
  }
});

const MAX_SEARCH_TEXT = 100;

/** The trimmed text, or null when it is missing, not a string or too long. */
function searchText(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text && text.length <= MAX_SEARCH_TEXT ? text : null;
}

// POST /campaigns/:id/scrape — delegated to lead-service in microservices mode
router.post("/:id/scrape", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const campaignId = req.params.id;
  const { keyword, location, maxResults } = (req.body ?? {}) as Record<string, unknown>;

  try {
    const campaign = await prisma.campaign.findFirst({
      where: { id: campaignId, organizationId },
      select: { id: true },
    });
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });

    const what = searchText(keyword);
    const where = searchText(location);
    if (!what || !where) {
      return res.status(400).json({
        error: "invalid_search",
        explanation: `Enter a business type and a place, each at most ${MAX_SEARCH_TEXT} characters.`,
      });
    }

    let upstream;
    try {
      upstream = await fetch(`${LEAD_SERVICE_URL}/internal/scrape`, {
        method: "POST",
        headers: internalHeaders(),
        body: JSON.stringify({
          organizationId,
          keyword: what,
          location: where,
          maxResults,
          campaignId,
        }),
      });
    } catch (netErr) {
      // The error's text holds the internal address.
      console.error("[campaign-service] scrape network error:", (netErr as Error)?.name);
      return res.status(503).json({
        error: "lead_search_unavailable",
        explanation: "Lead search isn't available right now. Try again in a few minutes.",
      });
    }

    const body: any = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      return res.status(upstream.status).json(body);
    }
    await writeAuditLog(req, "LEAD_SEARCH", "Campaign", campaignId);
    return res.json(body);
  } catch (error) {
    // The name only: a database error's text can quote the query.
    console.error("[campaign-service] scrape error:", (error as Error)?.name);
    return res.status(500).json({ error: "Lead search failed" });
  }
});

// POST /campaigns/:id/call — enqueue background campaign execution
//
// Mirrors the monolith pre-check (Phase 1 wrap-up Task 2): refuse with 429
// if the projected dispatch would exceed the org's VAPI_CALL quota, unless
// `?force=true` opts into a partial run.
async function enqueueCampaignCalls(req: Request, res: Response) {
  const { organizationId } = (req as AuthRequest).user!;
  const campaignId = req.params.id;
  const force = req.query.force === "true" || req.query.force === "1";

  try {
    const campaign = await prisma.campaign.findUnique({
      where: { id: campaignId, organizationId },
    });

    if (!campaign) {
      return res.status(404).json({ error: "Campaign not found" });
    }

    if (campaign.status === "RUNNING" || campaign.status === "CALLING") {
      return res.status(400).json({ error: "Campaign already running" });
    }

    const blacklisted = await prisma.blacklist.findMany({
      where: { organizationId },
      select: { phoneNumber: true },
    });
    const blacklistedSet = new Set(blacklisted.map((b: { phoneNumber: string }) => b.phoneNumber));

    const allLeads = await prisma.lead.findMany({
      where: {
        campaignId,
        organizationId,
        ...startable(),
      },
      select: { id: true, phone: true, score: true, createdAt: true, callAttempts: true, consentGiven: true },
      // Wave F1 — dial high-score leads first. Nulls (un-scored) sort last.
      orderBy: [{ score: { sort: "desc", nulls: "last" } }, { createdAt: "asc" }],
    });
    const leads = allLeads.filter(
      (l: { id: string; phone: string | null }) => l.phone && !blacklistedSet.has(l.phone)
    );

    if (leads.length === 0) {
      // Not if another request has started a run meanwhile.
      await prisma.campaign.updateMany({
        where: { id: campaignId, organizationId, status: { notIn: ["RUNNING", "CALLING"] } },
        data: { status: "COMPLETED" },
      });
      return res.json({ success: true, message: "No new leads to call", totalLeads: 0 });
    }

    // Each would be refused and marked as skipped for good (CAL-095).
    if (!leads.some((l: { consentGiven: boolean }) => l.consentGiven)) {
      return res.status(409).json({
        error: "no_consent",
        explanation: "None of these leads has consent to be called on record, so nobody was called.",
      });
    }

    if (!force) {
      const sub = await prisma.subscription.findUnique({
        where: { organizationId },
        include: { plan: true, organization: { select: { status: true } } },
      });
      // A trial's calls are for its whole life, not for a month (CAL-076).
      const trial = !!sub && onTrialMoney(sub.organization, sub);
      const limit = trial
        ? TRIAL_LIMITS.calls
        : ((sub?.plan?.maxCallsPerMonth ?? sub?.plan?.monthlyCallQuota ?? null) as number | null);
      if (limit !== null) {
        const now = new Date();
        const start = new Date(now.getFullYear(), now.getMonth(), 1);
        const usage = await prisma.usageRecord.findUnique({
          where: {
            organizationId_periodStart: { organizationId, periodStart: start },
          },
          select: { callsMade: true },
        });
        const current = trial ? (await trialUsage(prisma, organizationId)).calls : (usage?.callsMade ?? 0);
        if (current + leads.length > limit) {
          return res.status(429).json({
            error: "QUOTA_WOULD_BE_EXCEEDED",
            kind: "VAPI_CALL",
            current,
            limit,
            requested: leads.length,
            message: trial
              ? "This campaign has more leads than your trial has calls left. Re-run with ?force=true to dispatch a partial run, or choose a plan."
              : "Starting this campaign would exceed your monthly call quota. Re-run with ?force=true to dispatch a partial run, or upgrade your plan.",
          });
        }
      }
    }

    // Each call is checked too, but "started" must be true (D-016, CAL-180).
    try {
      await reserveSpend(organizationId, RUN_RESERVATION_CENTS, { action: "campaign-run" });
    } catch (err) {
      const refusal = refusalAnswer(err);
      if (!refusal) throw err;
      return res.status(refusal.status).json({ error: refusal.error, explanation: refusal.explanation });
    }

    const jobId = await startCampaignRun(campaignId, organizationId, leads);
    if (!jobId) return res.status(400).json({ error: "Campaign already running" });

    await writeAuditLog(req, "CAMPAIGN_START", "Campaign", campaignId, { leads: leads.length });
    res.json({ success: true, jobId, totalLeads: leads.length });
  } catch (error: any) {
    console.error("Call Enqueue Error:", error?.name, error?.code);
    res.status(500).json({ error: "Could not start the campaign" });
  }
}

router.post("/:id/call", enqueueCampaignCalls);
router.post("/:id/call-leads", enqueueCampaignCalls);

// GET /campaigns/:id/progress
router.get("/:id/progress", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const campaignId = req.params.id;

  try {
    const campaign = await prisma.campaign.findUnique({
      where: { id: campaignId, organizationId },
      select: { id: true, status: true, jobId: true },
    });
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });

    let progress: { completed: number; total: number } = { completed: 0, total: 0 };
    if (campaign.jobId) {
      const job = await callQueue.getJob(campaign.jobId);
      if (job) {
        const p = job.progress;
        if (p && typeof p === "object" && "total" in p) {
          progress = p as { completed: number; total: number };
        }
      }
    }

    res.json({
      status: campaign.status,
      jobId: campaign.jobId,
      progress,
      campaignStatus: campaign.status,
    });
  } catch (error) {
    serverError(res, error);
  }
});

// POST /campaigns/:id/cancel
router.post("/:id/cancel", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const campaignId = req.params.id;

  try {
    const campaign = await prisma.campaign.findUnique({
      where: { id: campaignId, organizationId },
      select: { id: true, status: true },
    });
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });

    // The worker, the claim and a follow-up run read this before each call. A
    // follow-up call already being asked for still goes out.
    await prisma.campaign.update({
      where: { id: campaignId },
      data: { status: "CANCELLED" },
    });
    if (campaign.status !== "CANCELLED") await writeAuditLog(req, "CAMPAIGN_STOP", "Campaign", campaignId);

    res.json({ success: true });
  } catch (error) {
    serverError(res, error);
  }
});

// GET /campaigns/:id/followups/pending
router.get("/:id/followups/pending", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const campaignId = req.params.id;

  try {
    const due = await dueFollowUps(campaignId, organizationId);
    const [retryCount, followUpCount] = await Promise.all([
      prisma.lead.count({ where: due.retries }),
      prisma.lead.count({ where: due.followUps }),
    ]);

    res.json({ retryCount, followUpCount, total: retryCount + followUpCount });
  } catch (error) {
    serverError(res, error);
  }
});

/** A long run goes on after this. The frontend gives up after 15 s (lib/api.ts). */
const FOLLOWUP_ANSWER_MS = 10_000;

// POST /campaigns/:id/followups — start the calls that are due (lib/followUpRun.ts)
router.post("/:id/followups", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const campaign = await prisma.campaign.findUnique({
    where: { id: req.params.id, organizationId },
    include: { organization: true },
  });
  if (!campaign) return res.status(404).json({ error: "Campaign not found" });

  const progress: FollowUpProgress = { processed: 0, outsideHours: 0, notCalled: 0, stopped: null };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), FOLLOWUP_ANSWER_MS);
  });
  // Before the calls: a run that fails halfway has made some.
  await writeAuditLog(req, "CAMPAIGN_FOLLOWUPS_START", "Campaign", campaign.id);
  const run = runFollowUps(campaign, progress).then(() => false);
  try {
    const running = await Promise.race([run, late]);
    // Nobody waits for the rest of a late run, so report its failure here.
    if (running) {
      run.then(
        () => console.log(`[followUpRun] campaign ${campaign.id} ended late:`, JSON.stringify(progress)),
        (err) => reportError("job", "campaign-service", err),
      );
    }
    res.json({ success: true, ...progress, running });
  } catch (err) {
    // The crash guard answers 500 and reports the error's safe fields.
    console.error("[campaign-service] follow-up run failed");
    throw err;
  } finally {
    clearTimeout(timer);
  }
});

export default router;
