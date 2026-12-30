/**
 * Multi-channel outreach routes — Wave D.
 *
 *   POST   /api/outreach/sequences                       create draft
 *   GET    /api/outreach/sequences                       list (org-scoped)
 *   GET    /api/outreach/sequences/:id                   detail (with steps)
 *   POST   /api/outreach/sequences/:id/steps             append step (EMAIL|CALL|WAIT)
 *   PATCH  /api/outreach/sequences/:id/steps/:stepId
 *   DELETE /api/outreach/sequences/:id/steps/:stepId
 *   POST   /api/outreach/sequences/:id/recipients        bulk add
 *   POST   /api/outreach/sequences/:id/launch            mark RUNNING + stamp nextActionAt
 *   POST   /api/outreach/sequences/:id/{pause,resume}
 *
 * The orchestrator advances `OutreachRecipient.currentStep` each time a step
 * fires; this router only manages config + intake.
 */

import express, { type Request, type Response } from "express";
import { z } from "zod";
import { type Prisma, prisma, parsePhone, PHONE_NOT_CALLABLE, PHONE_PROBLEMS } from "@callora/shared";
import { authenticate, type AuthRequest } from "../middleware/requireAuth.js";
import { pauseReason, STEPS_LOCKED } from "../lib/pauseReason.js";
import { validateBody } from "../lib/validate.js";
import { writeAuditLog } from "../lib/audit.js";
import { ownsRecipientLinks } from "../lib/ownership.js";
import { coldSendingEnabled, COLD_EMAIL_OFF } from "../lib/coldSending.js";

const router = express.Router();
router.use(authenticate);

const seqCreateSchema = z.object({
  name: z.string().min(1).max(200),
  personaFromName: z.string().min(1).max(120),
  personaReplyTo: z.string().email().max(320).nullish(),
  personaSignatureHtml: z.string().max(20000).nullish(),
  sendingDays: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
  sendingStartHour: z.number().int().min(0).max(23).optional(),
  sendingEndHour: z.number().int().min(0).max(23).optional(),
  defaultTimezone: z.string().min(1).max(64).optional(),
  stopOnReply: z.boolean().optional(),
  stopOnCallBooked: z.boolean().optional(),
});

router.post(
  "/",
  validateBody(seqCreateSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof seqCreateSchema>;
    const created = await prisma.outreachSequence.create({
      data: {
        organizationId,
        name: body.name,
        personaFromName: body.personaFromName,
        personaReplyTo: body.personaReplyTo ?? null,
        personaSignatureHtml: body.personaSignatureHtml ?? null,
        sendingDays: body.sendingDays ?? [1, 2, 3, 4, 5],
        sendingStartHour: body.sendingStartHour ?? 9,
        sendingEndHour: body.sendingEndHour ?? 17,
        defaultTimezone: body.defaultTimezone ?? "America/New_York",
        stopOnReply: body.stopOnReply ?? true,
        stopOnCallBooked: body.stopOnCallBooked ?? true,
      },
    });
    await writeAuditLog(req, "OUTREACH_SEQUENCE_CREATE", "OutreachSequence", created.id, {
      name: created.name,
    });
    res.status(201).json(created);
  },
);

router.get("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const items = await prisma.outreachSequence.findMany({
    where: { organizationId, deletedAt: null },
    orderBy: { createdAt: "desc" },
  });
  res.json({ items });
});

router.get("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const seq = await prisma.outreachSequence.findFirst({
    where: { id: req.params.id, organizationId, deletedAt: null },
    include: { steps: { orderBy: { order: "asc" } } },
  });
  if (!seq) return res.status(404).json({ error: "not_found" });
  // Their last step may have gone out, so they get no later one (CAL-081).
  const unknownRecipients = await prisma.outreachRecipient.count({
    where: { sequenceId: seq.id, organizationId, status: "UNKNOWN" },
  });
  res.json({ ...seq, unknownRecipients, pausedReason: await pauseReason("OutreachSequence", seq) });
});

const stepBaseSchema = z.object({
  kind: z.enum(["EMAIL", "CALL", "WAIT"]),
  waitDays: z.number().int().min(0).max(60).optional(),
  subjectTemplate: z.string().max(500).optional(),
  bodyTemplate: z.string().max(50000).optional(),
  textBodyTemplate: z.string().max(50000).nullish(),
  useAiOpener: z.boolean().optional(),
  threadWithPrev: z.boolean().optional(),
  callPrompt: z.string().max(4000).optional(),
  callMaxDurationSec: z.number().int().min(30).max(900).optional(),
});

const stepCreateSchema = stepBaseSchema.refine(
  (v) =>
    v.kind !== "EMAIL" || (!!v.subjectTemplate && !!v.bodyTemplate),
  { message: "EMAIL step requires subjectTemplate + bodyTemplate" },
);

// PATCH allows any subset of fields. Skip the EMAIL-completeness refine for
// partial updates — the user might be patching only callPrompt etc.
const stepUpdateSchema = stepBaseSchema.partial();

async function assertSeqEditable(sequenceId: string, organizationId: string) {
  const seq = await prisma.outreachSequence.findFirst({
    where: { id: sequenceId, organizationId, deletedAt: null },
  });
  if (!seq) return { error: "not_found" as const };
  if (seq.status === "RUNNING" || seq.status === "COMPLETED") {
    return { error: "sequence_locked" as const };
  }
  return { seq };
}

router.post(
  "/:id/steps",
  validateBody(stepCreateSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const guard = await assertSeqEditable(req.params.id, organizationId);
    if (guard.error)
      return res
        .status(guard.error === "not_found" ? 404 : 409)
        .json({ error: guard.error });
    const body = req.body as z.infer<typeof stepCreateSchema>;
    const last = await prisma.outreachStep.findFirst({
      where: { sequenceId: req.params.id },
      orderBy: { order: "desc" },
    });
    const order = last ? last.order + 1 : 0;
    const created = await prisma.outreachStep.create({
      data: {
        sequenceId: req.params.id,
        order,
        kind: body.kind,
        waitDays: body.waitDays ?? (order === 0 ? 0 : 3),
        subjectTemplate: body.subjectTemplate ?? null,
        bodyTemplate: body.bodyTemplate ?? null,
        textBodyTemplate: body.textBodyTemplate ?? null,
        useAiOpener: body.useAiOpener ?? false,
        threadWithPrev: body.threadWithPrev ?? order !== 0,
        callPrompt: body.callPrompt ?? null,
        callMaxDurationSec: body.callMaxDurationSec ?? 300,
      },
    });
    res.status(201).json(created);
  },
);

router.patch(
  "/:id/steps/:stepId",
  validateBody(stepUpdateSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const guard = await assertSeqEditable(req.params.id, organizationId);
    if (guard.error === "not_found") return res.status(404).json({ error: guard.error });
    if (guard.error) return res.status(409).json({ error: guard.error, explanation: STEPS_LOCKED });
    // The step must belong to the sequence in the URL (CAL-103).
    const where = {
      id: req.params.stepId,
      sequenceId: req.params.id,
      sequence: { organizationId },
    };
    // The status again, in the write itself: the sequence may have started meanwhile.
    const { count } = await prisma.outreachStep.updateMany({
      where: { ...where, sequence: { organizationId, status: { notIn: ["RUNNING", "COMPLETED"] } } },
      // The date: without a change, updateMany counts 0 (CAL-120).
      data: { ...req.body, updatedAt: new Date() },
    });
    if (!count) {
      const started = (await assertSeqEditable(req.params.id, organizationId)).error === "sequence_locked";
      if (started) return res.status(409).json({ error: "sequence_locked", explanation: STEPS_LOCKED });
      return res.status(404).json({ error: "step_not_found" });
    }
    await writeAuditLog(req, "OUTREACH_STEP_UPDATE", "OutreachStep", req.params.stepId, {
      sequenceId: req.params.id,
      changed: Object.keys(req.body),
    });
    res.json(await prisma.outreachStep.findFirst({ where }));
  },
);

router.delete("/:id/steps/:stepId", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const guard = await assertSeqEditable(req.params.id, organizationId);
  if (guard.error)
    return res
      .status(guard.error === "not_found" ? 404 : 409)
      .json({ error: guard.error });
  const { count } = await prisma.outreachStep.deleteMany({
    where: {
      id: req.params.stepId,
      sequenceId: req.params.id,
      sequence: { organizationId },
    },
  });
  if (!count) return res.status(404).json({ error: "step_not_found" });
  res.status(204).end();
});

const MAX_PHONE_LENGTH = 40;
// All of them: the page keeps the refused lines, to correct and send again.
const MAX_REFUSED_LISTED = 5000;

/**
 * Why a recipient's number can't be called, for the customer; null if it can.
 * The stored text stays as typed, so only what needs no interpreting passes
 * (CAL-097).
 */
function phoneRefusal(phone: string): string | null {
  if (phone.length > MAX_PHONE_LENGTH) return PHONE_PROBLEMS.not_a_number;
  const parsed = parsePhone(phone);
  if ("problem" in parsed) return PHONE_PROBLEMS[parsed.problem];
  return parsed.callable ? null : PHONE_NOT_CALLABLE;
}

/**
 * The same address and number, however the number is written. The unique key of the
 * table lets entries without an address or number through again (CAL-184). The claim
 * on each step already stops a second call or email; this keeps the list right. Two
 * people at one number, each with an address, stay apart. An old number that can't be
 * dialled as stored doesn't stand in the way of the corrected one.
 */
function recipientKey(email: string | null, phone: string | null): string {
  const parsed = phone ? parsePhone(phone) : null;
  return `${email ?? ""}|${parsed && "e164" in parsed && parsed.callable ? parsed.e164 : (phone ?? "")}`;
}

const recipientsAddSchema = z.object({
  recipients: z
    .array(
      z.object({
        email: z.string().email().nullish(),
        // Checked per row, so that one bad number doesn't refuse the whole request.
        phone: z.string().nullish(),
        contactId: z.string().nullish(),
        leadId: z.string().nullish(),
        vars: z.record(z.unknown()).optional(),
      }),
    )
    .min(1)
    .max(5000),
});

router.post(
  "/:id/recipients",
  validateBody(recipientsAddSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const seq = await prisma.outreachSequence.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
    });
    if (!seq) return res.status(404).json({ error: "not_found" });

    const body = req.body as z.infer<typeof recipientsAddSchema>;
    // IDs sent with the recipients must be the caller's own records (CAL-103).
    if (!(await ownsRecipientLinks(organizationId, body.recipients))) {
      return res.status(404).json({ error: "not_found" });
    }
    const existing: { email: string | null; phone: string | null }[] = await prisma.outreachRecipient.findMany({
      where: { sequenceId: seq.id, organizationId },
      select: { email: true, phone: true },
    });
    const known = new Set(existing.map((e) => recipientKey(e.email, e.phone)));
    let inserted = 0;
    let skipped = 0;
    // `row` counts the recipients sent, from 1. Never the number itself.
    const refused: { row: number; reason: string }[] = [];
    let refusedCount = 0;
    for (const [index, r] of body.recipients.entries()) {
      // Blank is no number: such a recipient gets the email steps only.
      const phone = r.phone?.trim() ? r.phone : null;
      if (!r.email && !phone) {
        skipped++;
        continue;
      }
      const why = phone ? phoneRefusal(phone) : null;
      if (why) {
        skipped++;
        refusedCount++;
        if (refused.length < MAX_REFUSED_LISTED) {
          const hint = r.email ? " To send email only, leave the phone number empty." : "";
          refused.push({ row: index + 1, reason: why + hint });
        }
        continue;
      }
      const email = r.email?.toLowerCase() ?? null;
      const key = recipientKey(email, phone);
      if (known.has(key)) {
        skipped++;
        continue;
      }
      try {
        await prisma.outreachRecipient.create({
          data: {
            sequenceId: seq.id,
            organizationId,
            email,
            phone,
            contactId: r.contactId ?? null,
            leadId: r.leadId ?? null,
            vars: (r.vars ?? {}) as Prisma.InputJsonValue,
          },
        });
        known.add(key);
        inserted++;
      } catch {
        skipped++;
      }
    }
    await prisma.outreachSequence.update({
      where: { id: seq.id },
      data: { totalRecipients: { increment: inserted } },
    });
    res.json({ inserted, skipped, refused, refusedCount });
  },
);

const launchSchema = z.object({ startAt: z.string().datetime().optional() });

router.post(
  "/:id/launch",
  validateBody(launchSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const seq = await prisma.outreachSequence.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
      include: { steps: true },
    });
    if (!seq) return res.status(404).json({ error: "not_found" });
    if (!coldSendingEnabled() && seq.steps.some((s: { kind: string }) => s.kind === "EMAIL")) {
      return res.status(409).json(COLD_EMAIL_OFF);
    }
    if (seq.status === "RUNNING") return res.status(409).json({ error: "already_running" });
    if (!seq.steps.length) return res.status(400).json({ error: "no_steps" });

    const startAt = (req.body as { startAt?: string }).startAt
      ? new Date((req.body as { startAt: string }).startAt)
      : new Date();

    const updated = await prisma.outreachRecipient.updateMany({
      where: { sequenceId: seq.id, status: "PENDING" },
      data: { status: "ACTIVE", nextActionAt: startAt },
    });
    const out = await prisma.outreachSequence.update({
      where: { id: seq.id },
      data: { status: "RUNNING", launchedAt: new Date() },
    });
    await writeAuditLog(req, "OUTREACH_SEQUENCE_LAUNCH", "OutreachSequence", seq.id, {
      activated: updated.count,
    });
    res.json({ sequence: out, activated: updated.count });
  },
);

router.post("/:id/pause", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const seq = await prisma.outreachSequence.findFirst({
    where: { id: req.params.id, organizationId, deletedAt: null },
  });
  if (!seq) return res.status(404).json({ error: "not_found" });
  if (seq.status !== "RUNNING")
    return res.status(409).json({ error: "invalid_status", status: seq.status });
  const updated = await prisma.outreachSequence.update({
    where: { id: seq.id },
    data: { status: "PAUSED" },
  });
  await writeAuditLog(req, "OUTREACH_SEQUENCE_PAUSE", "OutreachSequence", seq.id);
  res.json(updated);
});

router.post("/:id/resume", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const seq = await prisma.outreachSequence.findFirst({
    where: { id: req.params.id, organizationId, deletedAt: null },
    include: { steps: true },
  });
  if (!seq) return res.status(404).json({ error: "not_found" });
  if (!coldSendingEnabled() && seq.steps.some((s: { kind: string }) => s.kind === "EMAIL")) {
    return res.status(409).json(COLD_EMAIL_OFF);
  }
  if (seq.status !== "PAUSED")
    return res.status(409).json({ error: "invalid_status", status: seq.status });
  const updated = await prisma.outreachSequence.update({
    where: { id: seq.id },
    data: { status: "RUNNING" },
  });
  await writeAuditLog(req, "OUTREACH_SEQUENCE_RESUME", "OutreachSequence", seq.id);
  res.json(updated);
});

export default router;
