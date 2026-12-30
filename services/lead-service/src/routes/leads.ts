import express, { Request, Response } from "express";
import { CUSTOMER_CALL_FIELDS, customerCall, prisma, serverError } from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";

const router = express.Router();

router.use(authenticate);

/** A link stored before CAL-103 can name another customer's campaign: hide it (CAL-120). */
function ownCampaign<T extends { organizationId: string; campaign: { organizationId: string } | null }>(lead: T) {
  return lead.campaign?.organizationId === lead.organizationId ? lead : { ...lead, campaign: null };
}

// GET /leads?status=PENDING_RETRY,PENDING_FOLLOWUP (optional comma-separated filter)
router.get("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const statusFilter = req.query.status as string | undefined;

  try {
    const where: any = { organizationId };
    if (statusFilter) {
      const statuses = statusFilter.split(",").map((s) => s.trim());
      where.status = { in: statuses };
    }

    const leads = await prisma.lead.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: { campaign: true, calls: { select: CUSTOMER_CALL_FIELDS } },
    });
    res.json(leads.map((lead) => ownCampaign({ ...lead, calls: lead.calls.map(customerCall) })));
  } catch (error) {
    serverError(res, error);
  }
});

// PATCH /leads/:id/schedule-followup — manually schedule a follow-up for any lead
router.patch("/:id/schedule-followup", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { type, scheduledAt } = req.body as {
    type: "PENDING_RETRY" | "PENDING_FOLLOWUP";
    scheduledAt: string;
  };

  if (!type || !scheduledAt) {
    return res.status(400).json({ error: "type and scheduledAt are required" });
  }
  if (type !== "PENDING_RETRY" && type !== "PENDING_FOLLOWUP") {
    return res.status(400).json({ error: "type must be PENDING_RETRY or PENDING_FOLLOWUP" });
  }

  try {
    const lead = await prisma.lead.findUnique({
      where: { id: req.params.id, organizationId },
      select: { id: true },
    });
    if (!lead) return res.status(404).json({ error: "Lead not found" });

    const date = new Date(scheduledAt);
    if (isNaN(date.getTime())) {
      return res.status(400).json({ error: "Invalid scheduledAt date" });
    }

    // In the condition, so that an opt-out in this moment isn't overwritten (CAL-275).
    const { count } = await prisma.lead.updateMany({
      where: { id: lead.id, organizationId, doNotCall: false, status: { not: "DO_NOT_CALL" } },
      data: {
        status: type,
        nextCallAt: type === "PENDING_RETRY" ? date : null,
        followUpAt: type === "PENDING_FOLLOWUP" ? date : null,
      },
    });
    if (count === 0) {
      return res.status(409).json({ error: "DO_NOT_CALL", message: "This lead asked not to be called, so no follow-up can be scheduled." });
    }
    const updated = await prisma.lead.findUnique({ where: { id: lead.id, organizationId }, include: { campaign: true } });
    if (!updated) return res.status(404).json({ error: "Lead not found" });

    res.json(ownCampaign(updated));
  } catch (error) {
    serverError(res, error);
  }
});

// GET /leads/:id
router.get("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const lead = await prisma.lead.findUnique({
      where: { id: req.params.id, organizationId },
      include: { campaign: true, calls: { select: CUSTOMER_CALL_FIELDS } },
    });
    if (!lead) return res.status(404).json({ error: "Lead not found" });
    res.json(ownCampaign({ ...lead, calls: lead.calls.map(customerCall) }));
  } catch (error) {
    serverError(res, error);
  }
});

export default router;
