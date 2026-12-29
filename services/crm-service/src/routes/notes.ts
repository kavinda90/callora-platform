import express, { Request, Response } from "express";
import { z } from "zod";
import { prisma, serverError } from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";
import { ownsReferences } from "../lib/ownership.js";

const router = express.Router();

const content = z.string().trim().min(1, "Write a note first.").max(5000, "A note can have at most 5,000 characters.");
const newNote = z.object({ content, type: z.enum(["NOTE", "CALL", "EMAIL", "STATUS_CHANGE"]).default("NOTE") });
const changedNote = z.object({ content });
const invalid = (res: Response, error: z.ZodError) =>
  res.status(400).json({ error: "invalid_request", explanation: error.issues[0].message });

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
  } catch (err) {
    serverError(res, err);
  }
});

router.post("/", async (req: Request, res: Response) => {
  const { organizationId, userId } = (req as AuthRequest).user!;
  const { leadId, contactId } = req.body;
  const parsed = newNote.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    if (!(await ownsReferences(organizationId, { leadId, contactId }))) {
      return res.status(404).json({ error: "Not found" });
    }
    const note = await prisma.note.create({
      data: {
        ...parsed.data,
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
  } catch (err) {
    serverError(res, err);
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const parsed = changedNote.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    const note = await prisma.note.updateMany({
      where: { id: req.params.id, organizationId },
      data: parsed.data,
    });
    res.json(note);
  } catch (err) {
    serverError(res, err);
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    await prisma.note.deleteMany({ where: { id: req.params.id, organizationId } });
    res.json({ success: true });
  } catch (err) {
    serverError(res, err);
  }
});

export default router;
