/**
 * Lead intelligence routes — Wave F1.
 *
 *   POST   /api/leads/:id/enrich        re-run enrichment + score (manual)
 *   GET    /api/leads/:id/intel         enrichment + score + best time
 *   POST   /api/leads/:id/intent        push an intent event
 *   GET    /api/leads/:id/intent        list recent intent events
 *
 * The bulk path (campaign-launch dial-ordering by score) lives in
 * campaign-service and reads `Lead.score` directly — no API needed.
 */

import express, { type Request, type Response } from "express";
import { z } from "zod";
import { type Prisma, prisma } from "@callora/shared";
import { authenticate, type AuthRequest } from "../middleware/requireAuth.js";
import { validateBody } from "../lib/validate.js";
import { enrichLead, type Enrichment } from "../services/enrichment.js";
import { scoreLead } from "../services/leadScorer.js";
import { scoringBudget } from "../lib/scoringBudget.js";
import { predictBestTime } from "../services/bestTimePredictor.js";

const router = express.Router();
router.use(authenticate);

const MAX_ENRICHING = 3;
/** Lookups under way, by organisation. */
const enriching = new Map<string, number>();

router.post("/:id/enrich", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const lead = await prisma.lead.findFirst({
    where: { id: req.params.id, organizationId },
  });
  if (!lead) return res.status(404).json({ error: "not_found" });

  // Each reads a website for up to 8 seconds, so one customer gets a few at a time.
  const running = enriching.get(organizationId) ?? 0;
  if (running >= MAX_ENRICHING) {
    return res.status(429).json({ error: "too_many_enrichments", message: "Other leads are still being looked up. Try again in a few seconds." });
  }
  enriching.set(organizationId, running + 1);
  let enrichment: Enrichment;
  try {
    enrichment = await enrichLead({
      organizationId,
      businessName: lead.businessName,
      notes: lead.notes,
      address: lead.address,
    });
  } finally {
    const left = enriching.get(organizationId)! - 1;
    if (left > 0) enriching.set(organizationId, left);
    else enriching.delete(organizationId);
  }
  const recentIntent = await prisma.leadIntentEvent.findMany({
    where: { leadId: lead.id },
    orderBy: { occurredAt: "desc" },
    take: 5,
  });
  const budget = await scoringBudget(organizationId, 1);
  const score = await scoreLead({
    businessName: lead.businessName,
    phone: lead.phone,
    notes: lead.notes,
    enrichment,
    recentIntent: recentIntent.map((i: typeof recentIntent[number]) => ({ kind: i.kind, weight: i.weight })),
  }, budget);
  const best = await predictBestTime({
    organizationId,
    industry: enrichment.industry ?? lead.industry ?? null,
    state: lead.state ?? null,
  });

  const updated = await prisma.lead.update({
    where: { id: lead.id },
    data: {
      enrichmentJson: { ...enrichment },
      enrichedAt: new Date(),
      industry: enrichment.industry ?? lead.industry,
      score: score.score,
      scoreReason: score.reason,
      scoredAt: new Date(),
      bestCallHourLocal: best.hour,
      bestCallDow: best.dow,
    },
  });

  res.json({
    lead: updated,
    enrichment,
    score,
    bestTime: best,
  });
});

router.get("/:id/intel", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const lead = await prisma.lead.findFirst({
    where: { id: req.params.id, organizationId },
    select: {
      id: true,
      businessName: true,
      industry: true,
      score: true,
      scoreReason: true,
      scoredAt: true,
      enrichmentJson: true,
      enrichedAt: true,
      bestCallHourLocal: true,
      bestCallDow: true,
      state: true,
      timezone: true,
    },
  });
  if (!lead) return res.status(404).json({ error: "not_found" });
  res.json(lead);
});

const intentSchema = z.object({
  kind: z.enum([
    "WEBSITE_VISIT",
    "EMAIL_OPEN",
    "EMAIL_CLICK",
    "FORM_FILL",
    "CHECKOUT_ABANDONED",
    "PRICING_VIEW",
    "CUSTOM",
  ]),
  weight: z.number().int().min(1).max(50).optional(),
  metadata: z.record(z.unknown()).optional(),
});

router.post(
  "/:id/intent",
  validateBody(intentSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof intentSchema>;
    const lead = await prisma.lead.findFirst({
      where: { id: req.params.id, organizationId },
      select: { id: true, score: true, scoreReason: true },
    });
    if (!lead) return res.status(404).json({ error: "not_found" });

    const event = await prisma.leadIntentEvent.create({
      data: {
        leadId: lead.id,
        organizationId,
        kind: body.kind,
        weight: body.weight ?? defaultWeight(body.kind),
        metadata: body.metadata as Prisma.InputJsonValue,
      },
    });

    // Bump the lead score immediately by the event weight (capped 100).
    // The next manual `/enrich` call will re-derive a clean score from
    // scratch via Gemini.
    const newScore = Math.min(100, (lead.score ?? 50) + event.weight);
    await prisma.lead.update({
      where: { id: lead.id },
      data: { score: newScore, scoreReason: `intent:${body.kind}` },
    });

    res.status(201).json({ event, newScore });
  },
);

router.get("/:id/intent", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const events = await prisma.leadIntentEvent.findMany({
    where: { leadId: req.params.id, organizationId },
    orderBy: { occurredAt: "desc" },
    take: 50,
  });
  res.json({ items: events });
});

function defaultWeight(kind: string): number {
  switch (kind) {
    case "PRICING_VIEW": return 25;
    case "CHECKOUT_ABANDONED": return 30;
    case "FORM_FILL": return 25;
    case "EMAIL_CLICK": return 15;
    case "EMAIL_OPEN": return 5;
    case "WEBSITE_VISIT": return 10;
    default: return 10;
  }
}

export default router;
