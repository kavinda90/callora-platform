import express, { Request, Response } from "express";
import { prisma, serverError } from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";
import { writeAuditLog } from "../lib/audit.js";
import { ownLinks, ownsReferences } from "../lib/ownership.js";

const router = express.Router();

router.use(authenticate);

router.get("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { contactId, stage } = req.query;
  try {
    const deals = await prisma.deal.findMany({
      where: {
        organizationId,
        ...(contactId ? { contactId: String(contactId) } : {}),
        ...(stage ? { stage: String(stage) } : {}),
      },
      include: {
        contact: { select: { id: true, businessName: true, phone: true, organizationId: true } },
        assignedTo: { select: { id: true, name: true, email: true, organizationId: true } },
      },
      orderBy: { createdAt: "desc" },
    });
    res.json(deals.map((deal: Parameters<typeof ownLinks>[1]) => ownLinks(organizationId, deal)));
  } catch (err) {
    serverError(res, err);
  }
});

router.get("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const deal = await prisma.deal.findFirst({
      where: { id: req.params.id, organizationId },
      include: {
        contact: true,
        assignedTo: { select: { id: true, name: true, email: true, organizationId: true } },
      },
    });
    if (!deal) return res.status(404).json({ error: "Not found" });
    res.json(ownLinks(organizationId, deal));
  } catch (err) {
    serverError(res, err);
  }
});

router.post("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { title, contactId, value, probability, stage, closeDate, notes, assignedToId } = req.body;
  try {
    if (!(await ownsReferences(organizationId, { contactId, assignedToId }))) {
      return res.status(404).json({ error: "Not found" });
    }
    const deal = await prisma.deal.create({
      data: {
        title,
        contactId,
        value,
        probability,
        stage: stage ?? "PROSPECT",
        closeDate: closeDate ? new Date(closeDate) : null,
        notes,
        assignedToId: assignedToId ?? null,
        organizationId,
      },
    });
    res.status(201).json(deal);
  } catch (err) {
    serverError(res, err);
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { title, value, probability, stage, closeDate, notes, assignedToId: sentAssignee } = req.body;
  try {
    // Sent back unchanged, it may be someone who has left the team since. Not written
    // again either, or work that is moved at this moment would go back (CAL-259).
    const unchanged =
      typeof sentAssignee === "string" &&
      (await prisma.deal.count({ where: { id: req.params.id, organizationId, assignedToId: sentAssignee } })) > 0;
    const assignedToId = unchanged ? undefined : sentAssignee;
    if (!(await ownsReferences(organizationId, { assignedToId }))) {
      return res.status(404).json({ error: "Not found" });
    }
    const { count } = await prisma.deal.updateMany({
      where: { id: req.params.id, organizationId },
      data: {
        title,
        value,
        probability,
        stage,
        closeDate: closeDate ? new Date(closeDate) : undefined,
        notes,
        assignedToId,
        updatedAt: new Date(), // Without a change, updateMany counts 0: not "not found" (CAL-120).
      },
    });
    if (!count) return res.status(404).json({ error: "Not found" });
    // Wave G2 — push the change to GHL if a connection + pipeline mapping exists.
    if (stage !== undefined || title !== undefined || value !== undefined) {
      const { pushDeal } = await import("../services/ghlSync.js");
      pushDeal({ organizationId, dealId: req.params.id }).catch(() => {});
    }
    res.json({ success: true });
  } catch (err) {
    serverError(res, err);
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const { count } = await prisma.deal.deleteMany({ where: { id: req.params.id, organizationId } });
    if (count) await writeAuditLog(req, "DEAL_DELETE", "Deal", req.params.id);
    res.json({ success: true });
  } catch (err) {
    serverError(res, err);
  }
});

export default router;
