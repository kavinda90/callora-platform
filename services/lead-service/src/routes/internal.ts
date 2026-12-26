import express, { Request, Response } from "express";
import {
  prisma,
  assertWithinQuota,
  recordUsage,
  QuotaError,
  QuotaExceededError,
  isOrgClosed,
  isBlacklisted,
  parsePhone,
} from "@callora/shared";
import { GeminiService } from "../services/gemini.js";
import { PlacesService } from "../services/places.js";
import { VendorUnavailableError } from "../lib/circuitBreaker.js";
import {
  assertGeminiAllowed,
  SpendCapCheckError,
  SpendCapRefusedError,
} from "../lib/geminiGate.js";
import { describeVendorError } from "../lib/vendorError.js";
import { enrichLead } from "../services/enrichment.js";
import { scoreLead } from "../services/leadScorer.js";
import { predictBestTime } from "../services/bestTimePredictor.js";

const router = express.Router();

// Vendor keys are loaded lazily inside the service classes via
// `getServiceSecret()` from "@callora/shared". No per-tenant ApiKey lookups.

// Qualification may set the status of these only. Any other, one added later
// included, stays: an opt-out, a scheduled follow-up or a call still to come.
const QUALIFIABLE_STATUSES = ["CALLED", "QUALIFIED", "DISQUALIFIED", "FAILED"];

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
  const { leadId, organizationId, transcript: providedTranscript } = req.body as {
    leadId?: string;
    organizationId?: string;
    transcript?: string;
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

    await assertGeminiAllowed(lead.organizationId);

    const gemini = new GeminiService();
    geminiStarted = true;
    const analysis = await gemini.qualifyLead(
      transcript,
      lead.businessName,
      lead.organizationId
    );

    const newStatus = analysis.isQualified ? "QUALIFIED" : "CALLED";

    await prisma.lead.update({
      where: { id: lead.id, organizationId: lead.organizationId },
      data: {
        interestScore: analysis.interestScore,
        notes: analysis.summary,
      },
    });
    // In one statement, so a status set while Gemini answered is kept too.
    await prisma.lead.updateMany({
      where: {
        id: lead.id,
        organizationId: lead.organizationId,
        status: { in: QUALIFIABLE_STATUSES },
      },
      data: { status: newStatus },
    });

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
    if (error instanceof QuotaExceededError || error?.name === "QuotaExceededError") {
      return res.status(429).json({
        error: "quota_exceeded",
        message: error.message,
        kind: error.kind,
        current: error.current,
        limit: error.limit,
        units: error.units,
      });
    }
    if (error instanceof SpendCapRefusedError) {
      return res.status(429).json({ error: "spend_cap_exceeded" });
    }
    if (error instanceof SpendCapCheckError) {
      return res.status(503).json({ error: "spend_cap_check_failed" });
    }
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
 */
router.post("/scrape", async (req: Request, res: Response) => {
  const { organizationId, keyword, location, maxResults, campaignId } = req.body as {
    organizationId?: string;
    keyword?: string;
    location?: string;
    maxResults?: number;
    campaignId?: string;
  };

  if (!organizationId || !keyword || !location) {
    return res
      .status(400)
      .json({ error: "organizationId, keyword, and location are required" });
  }

  try {
    // Leads may only be added to the organisation's own campaign (CAL-103).
    if (campaignId) {
      const campaign = await prisma.campaign.findFirst({
        where: { id: campaignId, organizationId },
        select: { id: true },
      });
      if (!campaign) return res.status(404).json({ error: "Campaign not found" });
    }
    await assertWithinQuota(organizationId, "lead");

    const places = new PlacesService();
    const query = `${keyword} in ${location}`;
    const results = await places.findLeads(query, organizationId);
    const limited = results.slice(0, maxResults ?? 20);

    const created: string[] = [];
    let skipped = 0;

    for (const place of limited) {
      if (!place.phone) { skipped++; continue; }

      // A number that can't be called as written would never be dialled (CAL-097).
      const number = parsePhone(place.phone);
      if ("problem" in number || !number.callable) { skipped++; continue; }

      // Skip blacklisted numbers, however the entry was written
      if (await isBlacklisted(prisma, organizationId, place.phone)) { skipped++; continue; }

      // Skip duplicates within the org
      const existing = await prisma.lead.findFirst({
        where: { organizationId, phone: place.phone },
      });
      if (existing) { skipped++; continue; }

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
      await recordUsage(organizationId, "lead", 1);

      // Wave F1 — fire-and-forget enrichment + scoring + best-time predict.
      // Non-blocking so /internal/scrape stays fast. Failures are logged
      // and the lead just stays unscored (campaign launcher falls back to
      // creation order).
      (async () => {
        try {
          const enrichment = await enrichLead({
            businessName: place.name,
            notes: place.notes ?? null,
            address: place.address ?? null,
          });
          const intent = await prisma.leadIntentEvent.findMany({
            where: { leadId: lead.id },
            orderBy: { occurredAt: "desc" },
            take: 5,
          });
          const score = await scoreLead({
            businessName: place.name,
            phone: place.phone ?? null,
            notes: place.notes ?? null,
            enrichment,
            recentIntent: intent.map((i: typeof intent[number]) => ({ kind: i.kind, weight: i.weight })),
          });
          const best = await predictBestTime({
            organizationId,
            industry: enrichment.industry ?? null,
            state: null,
          });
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
          console.warn(
            `[lead-service] F1 enrichment failed for ${lead.id}:`,
            (err as Error).message,
          );
        }
      })();
    }

    return res.json({ created: created.length, skipped, leadIds: created });
  } catch (error: any) {
    if (error instanceof QuotaError) {
      return res.status(402).json({ error: "quota_exceeded", message: error.message });
    }
    if (error instanceof VendorUnavailableError || error?.name === "VendorUnavailableError") {
      return res.status(503).json({
        error: "vendor_unavailable",
        vendor: (error as VendorUnavailableError).vendor,
        message: error.message,
      });
    }
    if (error instanceof QuotaExceededError || error?.name === "QuotaExceededError") {
      return res.status(429).json({
        error: "quota_exceeded",
        message: error.message,
        kind: error.kind,
        current: error.current,
        limit: error.limit,
        units: error.units,
      });
    }
    // Not the error itself: a database error's text can quote a phone number.
    console.error("[lead-service] /internal/scrape error:", describeVendorError(error));
    res.status(500).json({ error: "Scrape failed" });
  }
});

export default router;
