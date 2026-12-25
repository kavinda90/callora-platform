import express, { Request, Response } from "express";
import { prisma } from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";
import { ownsReferences } from "../lib/ownership.js";

const router = express.Router();

router.use(authenticate);

router.get("/", async (req: Request, res: Response) => {
  const { organizationId, userId } = (req as AuthRequest).user!;
  const { leadId, contactId } = req.query;
  try {
    const notes = await prisma.note.findMany({
      where: {
        organizationId,
        ...(leadId ? { leadId: String(leadId) } : {}),
        ...(contactId ? { contactId: String(contactId) } : {}),
      },
      include: { author: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: "desc" },
    });
    res.json(notes);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/", async (req: Request, res: Response) => {
  const { organizationId, userId } = (req as AuthRequest).user!;
  const { content, type, leadId, contactId } = req.body;
  try {
    if (!(await ownsReferences(organizationId, { leadId, contactId }))) {
      return res.status(404).json({ error: "Not found" });
    }
    const note = await prisma.note.create({
      data: {
        content,
        type: type ?? "NOTE",
        authorId: userId,
        organizationId,
        leadId: leadId ?? null,
        contactId: contactId ?? null,
      },
    });
    // Wave G3 — push to GHL (no-ops without connection or contact link).
    const { pushNote } = await import("../services/ghlSync.js");
    pushNote({ organizationId, noteId: note.id }).catch(() => {});
    res.status(201).json(note);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { content } = req.body;
  try {
    const note = await prisma.note.updateMany({
      where: { id: req.params.id, organizationId },
      data: { content },
    });
    res.json(note);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    await prisma.note.deleteMany({ where: { id: req.params.id, organizationId } });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
