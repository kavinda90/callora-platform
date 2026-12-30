import express, { Request, Response } from "express";
import { prisma, serverError } from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";
import { writeAuditLog } from "../lib/audit.js";
import { ownLinks, ownsReferences } from "../lib/ownership.js";
import { tasksNotToCall } from "../lib/taskOptOuts.js";

const router = express.Router();

router.use(authenticate);

router.get("/", async (req: Request, res: Response) => {
  const { organizationId, userId } = (req as AuthRequest).user!;
  const { assignedToMe, completed, contactId, leadId } = req.query;
  try {
    const tasks = await prisma.task.findMany({
      where: {
        organizationId,
        ...(assignedToMe === "true" ? { assignedToId: userId } : {}),
        ...(completed !== undefined ? { completed: completed === "true" } : {}),
        ...(contactId ? { contactId: String(contactId) } : {}),
        ...(leadId ? { leadId: String(leadId) } : {}),
      },
      include: {
        assignedTo: { select: { id: true, name: true, email: true, organizationId: true } },
        lead: { select: { organizationId: true, phone: true, doNotCall: true, contactId: true } },
        contact: { select: { id: true, organizationId: true, phone: true } },
      },
      orderBy: { dueDate: "asc" },
    });
    const { marked, unclear } = await tasksNotToCall(organizationId, tasks);
    res.json(tasks.map(({ lead: _lead, contact: _contact, ...task }: (typeof tasks)[number]) => ({
      ...ownLinks(organizationId, task),
      doNotCall: marked.has(task.id),
      phoneUnclear: unclear.has(task.id),
    })));
  } catch (err) {
    serverError(res, err);
  }
});

router.post("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { title, description, dueDate, assignedToId, leadId, contactId } = req.body;
  try {
    if (!(await ownsReferences(organizationId, { assignedToId, leadId, contactId }))) {
      return res.status(404).json({ error: "Not found" });
    }
    const task = await prisma.task.create({
      data: {
        title,
        description,
        dueDate: dueDate ? new Date(dueDate) : null,
        assignedToId: assignedToId ?? null,
        leadId: leadId ?? null,
        contactId: contactId ?? null,
        organizationId,
      },
    });
    res.status(201).json(task);
  } catch (err) {
    serverError(res, err);
  }
});

router.patch("/:id/complete", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    await prisma.task.updateMany({
      where: { id: req.params.id, organizationId },
      data: { completed: true, completedAt: new Date() },
    });
    res.json({ success: true });
  } catch (err) {
    serverError(res, err);
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { title, description, dueDate, assignedToId: sentAssignee } = req.body;
  try {
    // Sent back unchanged, it may be someone who has left the team since. Not written
    // again either, or work that is moved at this moment would go back (CAL-259).
    const unchanged =
      typeof sentAssignee === "string" &&
      (await prisma.task.count({ where: { id: req.params.id, organizationId, assignedToId: sentAssignee } })) > 0;
    const assignedToId = unchanged ? undefined : sentAssignee;
    if (!(await ownsReferences(organizationId, { assignedToId }))) {
      return res.status(404).json({ error: "Not found" });
    }
    const { count } = await prisma.task.updateMany({
      where: { id: req.params.id, organizationId },
      data: {
        title,
        description,
        dueDate: dueDate ? new Date(dueDate) : undefined,
        assignedToId,
        updatedAt: new Date(), // Without a change, updateMany counts 0: not "not found" (CAL-120).
      },
    });
    if (!count) return res.status(404).json({ error: "Not found" });
    res.json({ success: true });
  } catch (err) {
    serverError(res, err);
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const { count } = await prisma.task.deleteMany({ where: { id: req.params.id, organizationId } });
    if (count) await writeAuditLog(req, "TASK_DELETE", "Task", req.params.id);
    res.json({ success: true });
  } catch (err) {
    serverError(res, err);
  }
});

export default router;
