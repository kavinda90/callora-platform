import express, { Request, Response } from "express";
import {
  prisma,
  assertWithinQuota, takeTrialLead,
  assertPlanLimitLeft,
  reserveSpend,
  reserveGemini,
  refusalAnswer,
  recordUsage,
  QuotaError,
  QuotaExceededError,
  isOrgClosed,
  isBlacklisted,
  parsePhone,
  phoneKey,
  type GeminiBudget,
  describeVendorError,
  TRIAL_LIMITS,
} from "@callora/shared";
import { GeminiService } from "../services/gemini.js";
import { linkContact } from "../services/leadContact.js";
import { PlacesService } from "../services/places.js";
import { VendorUnavailableError } from "../lib/circuitBreaker.js";
import { enrichLead } from "../services/enrichment.js";
import { scoreLead } from "../services/leadScorer.js";
import { scoringBudget } from "../lib/scoringBudget.js";
import { predictBestTime } from "../services/bestTimePredictor.js";

const router = express.Router();

// Vendor keys are loaded lazily inside the service classes via
// `getServiceSecret()` from "@callora/shared". No per-tenant ApiKey lookups.

// Qualification may set the status of these only. Any other, one added later
// included, stays: an opt-out, a scheduled follow-up or a call still to come.
const QUALIFIABLE_STATUSES = ["CALLED", "QUALIFIED", "DISQUALIFIED", "FAILED"];

// Reserved for one Places search before Google is asked.
const SEARCH_CENTS = 5;
// Google answers one search with at most 20 places.
const MAX_RESULTS = 20;

/** Answers a refused limit or spend check. False for any other error. */
function sendRefusal(res: Response, error: unknown): boolean {
  const refusal = refusalAnswer(error);
  if (!refusal) return false;
  const { status, ...body } = refusal;
  let facts = {};
  if ((error as Error).name === "QuotaExceededError") {
    const { message, kind, current, limit, units } = error as QuotaExceededError;
    facts = { message, kind, current, limit, units };
  }
  res.status(status).json({ ...body, ...facts });
  return true;
}

/**
 * POST /internal/qualify
 *
 * Body: { leadId: string, organizationId: string, transcript?: string }
 *
 * Loads the Lead (scoped to organizationId), runs Gemini qualification with
 * the platform Gemini key, updates the Lead row, and returns
 * { interestScore, summary, status }. `status` is the verdict; the Lead keeps
 * its own status unless it is one of QUALIFIABLE_STATUSES.
 *
 * 429 (quota or spend cap) and 503 mean that no Gemini request was made.
 */
router.post("/qualify", async (req: Request, res: Response) => {
  const { leadId, organizationId, transcript: providedTranscript, callLogId } = req.body as {
    leadId?: string;
    organizationId?: string;
    transcript?: string;
    /** The call of the transcript. */
    callLogId?: unknown;
  };

  // Strings only: an object here would be read as a query filter.
  if (typeof leadId !== "string" || typeof organizationId !== "string" || !leadId || !organizationId) {
    return res
      .status(400)
      .json({ error: "leadId and organizationId are required" });
  }

  let geminiStarted = false;
  try {
    const lead = await prisma.lead.findFirst({
      where: { id: leadId, organizationId },
      include: {
        calls: { orderBy: { createdAt: "desc" }, take: 1 },
      },
    });

    if (!lead) {
      return res.status(404).json({ error: "Lead not found" });
    }
    // Organisation being deleted: no Gemini call and no write (CAL-070).
    if (await isOrgClosed(organizationId)) {
      return res.status(409).json({ error: "organization_closed" });
    }

    const transcript =
      providedTranscript ||
      lead.calls[0]?.transcript ||
      "";

    if (!transcript) {
      return res.status(400).json({ error: "No transcript available to qualify" });
    }

    const budget = await reserveGemini(lead.organizationId);

    const gemini = new GeminiService();
    geminiStarted = true;
    const analysis = await gemini.qualifyLead(
      transcript,
      lead.businessName,
      budget
    );

    const newStatus = analysis.isQualified ? "QUALIFIED" : "CALLED";

    // A result can come late (CAL-223): it doesn't replace what a newer talk said.
    const call =
      typeof callLogId === "string"
        ? await prisma.callLog.findFirst({ where: { id: callLogId, leadId: lead.id }, select: { createdAt: true } })
        : null;
    const newest = call && {
      calls: {
        // The lead again: Prisma's subquery would read every customer's calls.
        none: { leadId: lead.id, createdAt: { gt: call.createdAt }, status: "COMPLETED" as const, transcript: { not: null, notIn: [""] } },
      },
    };

    await prisma.lead.updateMany({
      where: { id: lead.id, organizationId: lead.organizationId, ...newest },
      data: {
        // The summary goes on the call. The notes are the customer's own (CAL-177).
        interestScore: analysis.interestScore,
      },
    });
    // In one statement, so a status set while Gemini answered is kept too.
    const { count } = await prisma.lead.updateMany({
      where: {
        id: lead.id,
        organizationId: lead.organizationId,
        status: { in: QUALIFIABLE_STATUSES },
        ...newest,
      },
      data: { status: newStatus },
    });
    if (count && newStatus === "QUALIFIED") await linkContact(lead.id, lead.organizationId);

    return res.json({
      interestScore: analysis.interestScore,
      summary: analysis.summary,
      status: newStatus,
    });
  } catch (error: any) {
    if (error instanceof VendorUnavailableError || error?.name === "VendorUnavailableError") {
      return res.status(503).json({
        error: "vendor_unavailable",
        vendor: (error as VendorUnavailableError).vendor,
        message: error.message,
      });
    }
    if (sendRefusal(res, error)) return;
    if (!geminiStarted) {
      // The name only: a database error's text can quote the query.
      console.error("[lead-service] /internal/qualify failed before the request:", error?.name);
      return res.status(503).json({ error: "qualification_unavailable" });
    }
    // Not the error itself: a failed write's text can quote the summary.
    console.error("[lead-service] /internal/qualify error:", describeVendorError(error));
    res.status(500).json({ error: "Qualification failed" });
  }
});

/**
 * POST /internal/scrape
 *
 * Body: { organizationId, keyword, location, maxResults?, campaignId? }
 *
 * Uses the platform Google Maps + Gemini keys to discover and filter leads,
 * persists them to DB under organizationId, and returns
 * { created: number, skipped: number, leadIds: string[] }.
 *
 * A refusal is never that answer. 402 (blocked organisation, lead quota), 429
 * (Places limit or spend cap) and 503 (spend check failed) with an `error` code
 * mean that Google wasn't asked. A refusal of the scores alone refuses nothing:
 * they are then worked out without Gemini.
 */
router.post("/scrape", async (req: Request, res: Response) => {
  const { organizationId, keyword, location, maxResults, campaignId } = req.body as {
    organizationId?: string;
    keyword?: string;
    location?: string;
    maxResults?: unknown;
    campaignId?: string;
  };

  // Strings only: an object here would be read as a query filter.
  if (
    typeof organizationId !== "string" || !organizationId ||
    typeof keyword !== "string" || !keyword ||
    typeof location !== "string" || !location ||
    (campaignId != null && (typeof campaignId !== "string" || !campaignId))
  ) {
    return res
      .status(400)
      .json({ error: "organizationId, keyword, and location are required" });
  }

  const wanted = Math.floor(Number(maxResults));
  const max = wanted >= 1 ? Math.min(wanted, MAX_RESULTS) : MAX_RESULTS;

  try {
    // Leads may only be added to the organisation's own campaign (CAL-103).
    if (campaignId) {
      const campaign = await prisma.campaign.findFirst({
        where: { id: campaignId, organizationId },
        select: { id: true },
      });
      if (!campaign) return res.status(404).json({ error: "Campaign not found" });
    }
    // Also refuses a blocked or closed organisation.
    const { leadsLeft } = await assertWithinQuota(organizationId, "lead");
    const most = leadsLeft === null ? max : Math.min(max, leadsLeft);
    await assertPlanLimitLeft(organizationId, "PLACES");
    const places = new PlacesService();
    await places.assertAvailable();
    await reserveSpend(organizationId, SEARCH_CENTS);

    const query = `${keyword} in ${location}`;
    const results = await places.findLeads(query, organizationId, most);
    const limited = results.slice(0, most);

    const created: string[] = [];
    let skipped = 0;
    // One reservation for all the scores, made for the first lead added.
    let scoring: Promise<GeminiBudget | null> | undefined;

    for (const place of limited) {
      if (!place.phone) { skipped++; continue; }

      // A number that can't be called as written would never be dialled (CAL-097).
      const number = parsePhone(place.phone);
      if ("problem" in number || !number.callable) { skipped++; continue; }

      // Skip blacklisted numbers, however the entry was written
      if (await isBlacklisted(prisma, organizationId, place.phone)) { skipped++; continue; }

      // Skip duplicates within the org, however their number is written
      // (CAL-198). The last two digits only narrow down what is read.
      const similar: { phone: string | null; campaign: { name: string } | null }[] = await prisma.lead.findMany({
        where: { organizationId, OR: [{ phone: place.phone }, { phone: { endsWith: number.e164.slice(-2) } }] },
        select: { phone: true, campaign: { select: { name: true } } },
      });
      // A demo call's lead can't be called again, so it doesn't count.
      const known = similar.some(
        (l) => l.phone && l.campaign?.name !== "__DEMO__" && phoneKey(l.phone) === number.e164
      );
      if (known) { skipped++; continue; }

      // Deleted while Google was searching (CAL-106). The daily erase catches the rest.
      if (await isOrgClosed(organizationId)) break;

      // A trial's leads are counted before they are stored: 50 is all it gets (CAL-076).
      const trial = leadsLeft !== null;
      if (trial) {
        try {
          if (!(await takeTrialLead(organizationId))) break;
        } catch (error) {
          console.error("[lead-service] trial lead not counted, search ended:", { organizationId, code: describeVendorError(error).code });
          break;
        }
      }

      const lead = await prisma.lead.create({
        data: {
          organizationId,
          campaignId: campaignId ?? null,
          businessName: place.name,
          phone: place.phone,
          address: place.address ?? null,
          status: "NEW",
          notes: place.notes ?? null,
        },
      });
      created.push(lead.id);
      try {
        if (!trial) await recordUsage(organizationId, "lead", 1);
      } catch (error) {
        // The other results are paid for: a failed count doesn't lose them (CAL-194).
        console.error("[lead-service] lead not counted:", { organizationId, code: describeVendorError(error).code });
      }
      scoring ??= scoringBudget(organizationId, limited.length);

      // Wave F1 — fire-and-forget enrichment + scoring + best-time predict.
      // Non-blocking so /internal/scrape stays fast. Failures are logged
      // and the lead just stays unscored (campaign launcher falls back to
      // creation order).
      (async () => {
        try {
          const enrichment = await enrichLead({
            organizationId,
            businessName: place.name,
            notes: place.notes ?? null,
            address: place.address ?? null,
          });
          const intent = await prisma.leadIntentEvent.findMany({
            where: { leadId: lead.id },
            orderBy: { occurredAt: "desc" },
            take: 5,
          });
          const budget = await scoring!;
          const score = await scoreLead({
            businessName: place.name,
            phone: place.phone ?? null,
            notes: place.notes ?? null,
            enrichment,
            recentIntent: intent.map((i: typeof intent[number]) => ({ kind: i.kind, weight: i.weight })),
          }, budget);
          const best = await predictBestTime({
            organizationId,
            industry: enrichment.industry ?? null,
            state: null,
          });
          // Nothing about the lead may come back after a deletion (CAL-106).
          if (await isOrgClosed(organizationId)) return;
          await prisma.lead.update({
            where: { id: lead.id },
            data: {
              enrichmentJson: enrichment as never,
              enrichedAt: new Date(),
              industry: enrichment.industry ?? null,
              score: score.score,
              scoreReason: score.reason,
              scoredAt: new Date(),
              bestCallHourLocal: best.hour,
              bestCallDow: best.dow,
            },
          });
        } catch (err) {
          // Not the error's text: it can quote the lead.
          console.warn("[lead-service] F1 enrichment failed", {
            organizationId,
            code: describeVendorError(err).code,
          });
        }
      })();
    }

    return res.json({ created: created.length, skipped, leadIds: created });
  } catch (error: any) {
    if (error instanceof QuotaError) {
      return res.status(402).json({
        error: "quota_exceeded",
        message: error.message,
        ...(error.trial && {
          explanation: `Your trial's ${TRIAL_LIMITS.leads} leads are used up. Choose a plan on the Billing page to find more.`,
        }),
      });
    }
    if (sendRefusal(res, error)) return;
    if (error instanceof VendorUnavailableError || error?.name === "VendorUnavailableError") {
      return res.status(503).json({
        error: "vendor_unavailable",
        vendor: (error as VendorUnavailableError).vendor,
        message: error.message,
        explanation: "Lead search isn't available right now. Try again in a few minutes.",
      });
    }
    // Not the error itself: a failed query's text can quote the search or a lead.
    console.error("[lead-service] /internal/scrape error:", {
      organizationId,
      ...describeVendorError(error),
    });
    res.status(500).json({ error: "Scrape failed" });
  }
});

export default router;
