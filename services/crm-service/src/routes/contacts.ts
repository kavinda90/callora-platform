import express, { Request, Response } from "express";
import { prisma, serverError } from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";

const router = express.Router();

router.use(authenticate);

router.get("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { search } = req.query;
  try {
    const contacts = await prisma.contact.findMany({
      where: {
        organizationId,
        ...(search
          ? {
              OR: [
                { businessName: { contains: String(search), mode: "insensitive" } },
                { phone: { contains: String(search) } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: "desc" },
    });
    res.json(contacts);
  } catch (err) {
    serverError(res, err);
  }
});

router.get("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const contact = await prisma.contact.findFirst({
      where: { id: req.params.id, organizationId },
      // Linked rows are limited too: one stored for another organisation stays hidden (CAL-103).
      include: {
        leads: { where: { organizationId } },
        deals: { where: { organizationId } },
        tasks: { where: { organizationId } },
        notes: { where: { organizationId }, orderBy: { createdAt: "desc" } },
      },
    });
    if (!contact) return res.status(404).json({ error: "Not found" });
    res.json(contact);
  } catch (err) {
    serverError(res, err);
  }
});

const HISTORY_LIMIT = 50;

/**
 * What happened with a contact, newest first (CAL-268). Leads aren't linked to a
 * contact when they are found, so those with its phone number count too. Every part is limited
 * to the organisation: an old link can lead to another one (CAL-103).
 */
router.get("/:id/timeline", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const contact = await prisma.contact.findFirst({
      where: { id: req.params.id, organizationId },
      select: { id: true, phone: true },
    });
    if (!contact) return res.status(404).json({ error: "Not found" });

    const contactId = contact.id;
    const lead = { organizationId, OR: [{ contactId }, ...(contact.phone ? [{ phone: contact.phone }] : [])] };
    const own = { organizationId, deletedAt: null, OR: [{ contactId }, { lead }] };
    const take = HISTORY_LIMIT + 1;
    const [calls, notes, tasks, deals, emails] = await Promise.all([
      prisma.callLog.findMany({
        where: { lead, deletedAt: null },
        select: { id: true, status: true, duration: true, summary: true, createdAt: true },
        orderBy: { createdAt: "desc" },
        take,
      }),
      prisma.note.findMany({ where: own, select: { id: true, content: true, createdAt: true }, orderBy: { createdAt: "desc" }, take }),
      prisma.task.findMany({
        where: { ...own, completed: true, completedAt: { not: null } },
        select: { id: true, title: true, completedAt: true },
        orderBy: { completedAt: "desc" },
        take,
      }),
      prisma.deal.findMany({
        where: { organizationId, contactId, deletedAt: null },
        select: { id: true, title: true, createdAt: true },
        orderBy: { createdAt: "desc" },
        take,
      }),
      prisma.emailSend.findMany({
        where: { organizationId, contactId, sentAt: { not: null } },
        select: { id: true, status: true, sentAt: true, campaign: { select: { subject: true } } },
        orderBy: { sentAt: "desc" },
        take,
      }),
    ]);

    type Entry = { type: string; at: Date; sourceId: string; payload: Record<string, unknown> };
    const events: Entry[] = [];
    for (const { id, createdAt, summary, ...call } of calls) {
      // Until an outreach call has a result, its summary is our own note to match it by.
      const payload = { ...call, summary: summary?.startsWith("__outreach_recipient__:") ? null : summary };
      events.push({ type: "CALL", at: createdAt, sourceId: id, payload });
    }
    for (const { id, createdAt, ...payload } of notes) events.push({ type: "NOTE", at: createdAt, sourceId: id, payload });
    for (const { id, completedAt, title } of tasks) events.push({ type: "TASK_COMPLETED", at: completedAt!, sourceId: id, payload: { title } });
    for (const { id, createdAt, title } of deals) events.push({ type: "DEAL_CREATED", at: createdAt, sourceId: id, payload: { title } });
    for (const { id, sentAt, status, campaign } of emails) {
      events.push({ type: "EMAIL_SENT", at: sentAt!, sourceId: id, payload: { subject: campaign.subject, status } });
    }
    events.sort((a, b) => b.at.getTime() - a.at.getTime());
    res.json({ events: events.slice(0, HISTORY_LIMIT), hasMore: events.length > HISTORY_LIMIT });
  } catch (err) {
    serverError(res, err);
  }
});

router.post("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { businessName, phone, address, email } = req.body;
  try {
    const contact = await prisma.contact.create({
      data: { businessName, phone, address, email, organizationId },
    });
    res.status(201).json(contact);
  } catch (err) {
    serverError(res, err);
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { businessName, address, email } = req.body;
  try {
    const contact = await prisma.contact.updateMany({
      where: { id: req.params.id, organizationId },
      data: { businessName, address, email },
    });
    res.json(contact);
  } catch (err) {
    serverError(res, err);
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    await prisma.contact.deleteMany({ where: { id: req.params.id, organizationId } });
    res.json({ success: true });
  } catch (err) {
    serverError(res, err);
  }
});

export default router;
