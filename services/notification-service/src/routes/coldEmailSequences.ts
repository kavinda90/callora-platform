/**
 * Cold-email tenant routes — Wave A.
 *
 *   POST   /api/cold-email/sequences                       create draft sequence
 *   GET    /api/cold-email/sequences                       list (org-scoped)
 *   GET    /api/cold-email/sequences/:id                   detail (with steps)
 *   PATCH  /api/cold-email/sequences/:id                   edit while DRAFT/PAUSED
 *   POST   /api/cold-email/sequences/:id/steps             append step
 *   PATCH  /api/cold-email/sequences/:id/steps/:stepId     edit step (DRAFT/PAUSED)
 *   DELETE /api/cold-email/sequences/:id/steps/:stepId     remove step
 *   POST   /api/cold-email/sequences/:id/recipients        bulk add by emails or contactIds
 *   GET    /api/cold-email/sequences/:id/recipients        list with status
 *   POST   /api/cold-email/sequences/:id/launch            verify + materialize first nextSendAt
 *   POST   /api/cold-email/sequences/:id/pause
 *   POST   /api/cold-email/sequences/:id/resume
 *
 *   POST   /api/cold-email/verify                          ad-hoc free verification preview
 *
 * All endpoints require tenant JWT and are scoped to req.user.organizationId.
 *
 * The sender for each recipient is allocated lazily by the send worker
 * (Wave B). Wave A only verifies, persists recipients, and stamps
 * `nextSendAt` so a subsequent worker tick will pick them up.
 */

import express, { type Request, type Response } from "express";
import { z } from "zod";
import { type Prisma, prisma, pageQuery, readPage } from "@callora/shared";
import { authenticate, type AuthRequest } from "../middleware/requireAuth.js";
import { pauseReason, STEPS_LOCKED } from "../lib/pauseReason.js";
import { validateBody } from "../lib/validate.js";
import { writeAuditLog } from "../lib/audit.js";
import multer from "multer";
import { parse as parseCsv } from "fast-csv";
import { Readable } from "node:stream";
import { verifyAndCache, isSendable } from "../lib/emailVerifier.js";
import { lintColdEmail } from "../lib/spamLinter.js";
import { ownsRecipientLinks } from "../lib/ownership.js";
import { coldSendingEnabled, COLD_EMAIL_OFF } from "../lib/coldSending.js";

const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 } });
const MAX_CSV_ROWS = 10_000;

const router = express.Router();
router.use(authenticate);

// ---------------------------------------------------------------------
// Sequences
// ---------------------------------------------------------------------

const sequenceCreateSchema = z.object({
  name: z.string().min(1).max(200),
  personaFromName: z.string().min(1).max(120),
  personaReplyTo: z.string().email().max(320).nullish(),
  personaSignatureHtml: z.string().max(20000).nullish(),
  sendingDays: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
  sendingStartHour: z.number().int().min(0).max(23).optional(),
  sendingEndHour: z.number().int().min(0).max(23).optional(),
  defaultTimezone: z.string().min(1).max(64).optional(),
  stopOnReply: z.boolean().optional(),
  stopOnClick: z.boolean().optional(),
  throttlePerHour: z.number().int().min(1).max(1000).optional(),
});

router.post(
  "/",
  validateBody(sequenceCreateSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof sequenceCreateSchema>;

    if (
      body.sendingStartHour !== undefined &&
      body.sendingEndHour !== undefined &&
      body.sendingEndHour <= body.sendingStartHour
    ) {
      return res
        .status(400)
        .json({ error: "invalid_window", message: "sendingEndHour must be greater than sendingStartHour" });
    }

    const created = await prisma.coldSequence.create({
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
        stopOnClick: body.stopOnClick ?? false,
        throttlePerHour: body.throttlePerHour ?? 60,
      },
    });
    await writeAuditLog(req, "COLD_SEQUENCE_CREATE", "ColdSequence", created.id, {
      name: created.name,
    });
    res.status(201).json(created);
  },
);

router.get("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { cursor, limit } = pageQuery(req.query);
  const status = (req.query.status as string | undefined) || undefined;
  res.json(await readPage(prisma.coldSequence, {
    scope: { organizationId },
    filter: { deletedAt: null, ...(status && { status }) },
    cursor,
    limit,
  }));
});

router.get("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const seq = await prisma.coldSequence.findFirst({
    where: { id: req.params.id, organizationId, deletedAt: null },
    include: { steps: { orderBy: { order: "asc" } } },
  });
  if (!seq) return res.status(404).json({ error: "not_found" });
  res.json({ ...seq, pausedReason: await pauseReason("ColdSequence", seq) });
});

const sequencePatchSchema = sequenceCreateSchema.partial();

router.patch(
  "/:id",
  validateBody(sequencePatchSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const existing = await prisma.coldSequence.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
    });
    if (!existing) return res.status(404).json({ error: "not_found" });
    const locked = (status: string) =>
      res.status(409).json({ error: "sequence_locked", message: `Cannot edit a ${status} sequence` });
    if (existing.status === "RUNNING" || existing.status === "COMPLETED") return locked(existing.status);
    // The status again, in the write itself: it may have started meanwhile (CAL-248).
    const { count } = await prisma.coldSequence.updateMany({
      where: { id: existing.id, organizationId, deletedAt: null, status: { notIn: ["RUNNING", "COMPLETED"] } },
      data: { ...req.body, updatedAt: new Date() },
    });
    if (!count) return locked("RUNNING");
    await writeAuditLog(req, "COLD_SEQUENCE_UPDATE", "ColdSequence", existing.id);
    res.json(await prisma.coldSequence.findFirst({ where: { id: existing.id, organizationId } }));
  },
);

// ---------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------

const stepCreateSchema = z.object({
  waitDays: z.number().int().min(0).max(60).optional(),
  subjectTemplate: z.string().min(1).max(500),
  bodyTemplate: z.string().min(1).max(50000),
  textBodyTemplate: z.string().max(50000).nullish(),
  useAiOpener: z.boolean().optional(),
  threadWithPrev: z.boolean().optional(),
});

async function assertSequenceOwnedAndEditable(
  sequenceId: string,
  organizationId: string,
) {
  const seq = await prisma.coldSequence.findFirst({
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
    const guard = await assertSequenceOwnedAndEditable(req.params.id, organizationId);
    if (guard.error) return res.status(guard.error === "not_found" ? 404 : 409).json({ error: guard.error });

    const body = req.body as z.infer<typeof stepCreateSchema>;
    const last = await prisma.coldSequenceStep.findFirst({
      where: { sequenceId: req.params.id },
      orderBy: { order: "desc" },
    });
    const nextOrder = last ? last.order + 1 : 0;
    const created = await prisma.coldSequenceStep.create({
      data: {
        sequenceId: req.params.id,
        order: nextOrder,
        waitDays: body.waitDays ?? (nextOrder === 0 ? 0 : 3),
        subjectTemplate: body.subjectTemplate,
        bodyTemplate: body.bodyTemplate,
        textBodyTemplate: body.textBodyTemplate ?? null,
        useAiOpener: body.useAiOpener ?? false,
        threadWithPrev: body.threadWithPrev ?? nextOrder !== 0,
      },
    });
    await writeAuditLog(req, "COLD_STEP_CREATE", "ColdSequenceStep", created.id, {
      sequenceId: req.params.id,
      order: created.order,
    });
    res.status(201).json(created);
  },
);

router.patch(
  "/:id/steps/:stepId",
  validateBody(stepCreateSchema.partial()),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const guard = await assertSequenceOwnedAndEditable(req.params.id, organizationId);
    if (guard.error === "not_found") return res.status(404).json({ error: guard.error });
    if (guard.error) return res.status(409).json({ error: guard.error, explanation: STEPS_LOCKED });
    // The step must belong to the sequence in the URL (CAL-103).
    const where = {
      id: req.params.stepId,
      sequenceId: req.params.id,
      sequence: { organizationId },
    };
    // The status again, in the write itself: the sequence may have started meanwhile.
    const { count } = await prisma.coldSequenceStep.updateMany({
      where: { ...where, sequence: { organizationId, status: { notIn: ["RUNNING", "COMPLETED"] } } },
      // The date: without a change, updateMany counts 0 (CAL-120).
      data: { ...req.body, updatedAt: new Date() },
    });
    if (!count) {
      const started = (await assertSequenceOwnedAndEditable(req.params.id, organizationId)).error === "sequence_locked";
      if (started) return res.status(409).json({ error: "sequence_locked", explanation: STEPS_LOCKED });
      return res.status(404).json({ error: "step_not_found" });
    }
    await writeAuditLog(req, "COLD_STEP_UPDATE", "ColdSequenceStep", req.params.stepId, {
      sequenceId: req.params.id,
      changed: Object.keys(req.body),
    });
    res.json(await prisma.coldSequenceStep.findFirst({ where }));
  },
);

router.delete("/:id/steps/:stepId", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const guard = await assertSequenceOwnedAndEditable(req.params.id, organizationId);
  if (guard.error) return res.status(guard.error === "not_found" ? 404 : 409).json({ error: guard.error });
  const where = { id: req.params.stepId, sequenceId: req.params.id, sequence: { organizationId } };
  const step = await prisma.coldSequenceStep.findFirst({ where, select: { id: true } });
  if (!step) return res.status(404).json({ error: "step_not_found" });
  // Its emails would go with it, and with them their bounces and complaints (CAL-149).
  const count = await prisma.$transaction(async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => {
    // Waits for an email that is being written.
    await tx.$queryRaw`SELECT 1 FROM "ColdSequenceStep" WHERE "id" = ${step.id} FOR UPDATE`;
    const deleted = await tx.coldSequenceStep.deleteMany({
      where: { ...where, sends: { none: { status: { not: "SKIPPED" } } } },
    });
    return deleted.count;
  });
  if (!count) {
    return res.status(409).json({
      error: "step_has_sent",
      explanation: "This step has sent email, so it can't be deleted. You can still change its text.",
    });
  }
  res.status(204).end();
});

// ---------------------------------------------------------------------
// Recipients
// ---------------------------------------------------------------------

const recipientsAddSchema = z.union([
  z.object({
    emails: z
      .array(
        z.object({
          email: z.string().email(),
          vars: z.record(z.unknown()).optional(),
          contactId: z.string().nullish(),
          leadId: z.string().nullish(),
        }),
      )
      .min(1)
      .max(5000),
  }),
  z.object({ contactIds: z.array(z.string()).min(1).max(5000) }),
]);

router.post(
  "/:id/recipients",
  validateBody(recipientsAddSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const seq = await prisma.coldSequence.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
    });
    if (!seq) return res.status(404).json({ error: "not_found" });

    const body = req.body as z.infer<typeof recipientsAddSchema>;
    const incoming: Array<{
      email: string;
      vars: Record<string, unknown>;
      contactId: string | null;
      leadId: string | null;
    }> = [];

    if ("contactIds" in body) {
      const contacts = await prisma.contact.findMany({
        where: { id: { in: body.contactIds }, organizationId, email: { not: null } },
        select: { id: true, email: true, businessName: true },
      });
      for (const c of contacts) {
        if (!c.email) continue;
        incoming.push({
          email: c.email.trim().toLowerCase(),
          vars: { businessName: c.businessName },
          contactId: c.id,
          leadId: null,
        });
      }
    } else {
      for (const r of body.emails) {
        incoming.push({
          email: r.email.trim().toLowerCase(),
          vars: r.vars ?? {},
          contactId: r.contactId ?? null,
          leadId: r.leadId ?? null,
        });
      }
    }

    // IDs sent with the addresses must be the caller's own records (CAL-103).
    if (!(await ownsRecipientLinks(organizationId, incoming))) {
      return res.status(404).json({ error: "not_found" });
    }

    let inserted = 0;
    let skipped = 0;
    let suppressed = 0;

    for (const r of incoming) {
      // Suppression scrub (org-scoped + global) BEFORE insert.
      const sup = await prisma.emailSuppression.findFirst({
        where: { email: r.email, OR: [{ organizationId }, { organizationId: null }] },
      });
      if (sup) {
        suppressed++;
        continue;
      }
      try {
        await prisma.coldRecipient.create({
          data: {
            sequenceId: seq.id,
            organizationId,
            email: r.email,
            contactId: r.contactId,
            leadId: r.leadId,
            vars: r.vars as Prisma.InputJsonValue,
          },
        });
        inserted++;
      } catch {
        // unique violation (duplicate email in this sequence)
        skipped++;
      }
    }

    await prisma.coldSequence.update({
      where: { id: seq.id },
      data: { totalRecipients: { increment: inserted } },
    });
    await writeAuditLog(req, "COLD_RECIPIENTS_ADD", "ColdSequence", seq.id, {
      inserted,
      skipped,
      suppressed,
    });
    res.json({ inserted, skipped, suppressed });
  },
);

// CSV import — Wave E. Accepts a CSV with at minimum an `email` column;
// any other columns are merged into vars JSON. Suppression-scrubbed at
// insert time. Capped at MAX_CSV_ROWS rows.
router.post(
  "/:id/recipients/import",
  upload.single("file"),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    if (!req.file) return res.status(400).json({ error: "missing_file" });
    if (!/\.csv$/i.test(req.file.originalname || "")) {
      return res.status(400).json({ error: "invalid_file_type" });
    }
    const seq = await prisma.coldSequence.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
    });
    if (!seq) return res.status(404).json({ error: "not_found" });

    const rows: Array<{ email: string; vars: Record<string, unknown> }> = [];
    const errors: string[] = [];
    let rowIndex = 0;
    let aborted = false;

    await new Promise<void>((resolve) => {
      const parser = parseCsv({ headers: true, ignoreEmpty: true, trim: true });
      parser.on("data", (row: Record<string, string>) => {
        rowIndex++;
        if (rowIndex > MAX_CSV_ROWS) {
          aborted = true;
          parser.end();
          return;
        }
        const email = (row.email || row.Email || "").trim().toLowerCase();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          errors.push(`row ${rowIndex}: invalid email`);
          return;
        }
        const { email: _e, Email: _E, ...vars } = row;
        rows.push({ email, vars });
      });
      parser.on("end", () => resolve());
      parser.on("error", (e) => {
        errors.push(`parser: ${e.message}`);
        resolve();
      });
      Readable.from(req.file!.buffer).pipe(parser);
    });

    if (aborted) {
      return res
        .status(400)
        .json({ error: "row_limit_exceeded", limit: MAX_CSV_ROWS });
    }

    let inserted = 0;
    let suppressed = 0;
    let skipped = 0;
    for (const r of rows) {
      const sup = await prisma.emailSuppression.findFirst({
        where: { email: r.email, OR: [{ organizationId }, { organizationId: null }] },
      });
      if (sup) {
        suppressed++;
        continue;
      }
      try {
        await prisma.coldRecipient.create({
          data: {
            sequenceId: seq.id,
            organizationId,
            email: r.email,
            vars: r.vars as Prisma.InputJsonValue,
          },
        });
        inserted++;
      } catch {
        skipped++;
      }
    }

    if (inserted) {
      await prisma.coldSequence.update({
        where: { id: seq.id },
        data: { totalRecipients: { increment: inserted } },
      });
    }
    await writeAuditLog(req, "COLD_RECIPIENTS_CSV", "ColdSequence", seq.id, {
      inserted,
      suppressed,
      skipped,
      parseErrors: errors.length,
    });
    res.json({ inserted, suppressed, skipped, errors });
  },
);

router.get("/:id/recipients", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { cursor, limit } = pageQuery(req.query);
  const seq = await prisma.coldSequence.findFirst({
    where: { id: req.params.id, organizationId, deletedAt: null },
    select: { id: true },
  });
  if (!seq) return res.status(404).json({ error: "not_found" });

  const { items, nextCursor } = await readPage(prisma.coldRecipient, {
    scope: { sequenceId: seq.id },
    cursor,
    limit,
    select: {
      id: true,
      email: true,
      status: true,
      currentStep: true,
      nextSendAt: true,
      verificationResult: true,
      contactId: true,
      leadId: true,
      createdAt: true,
    },
  });
  // When a send's result isn't known, the recipient is held (CAL-169).
  const unknown: Array<{ recipientId: string; createdAt: Date }> = await prisma.coldSend.findMany({
    where: {
      organizationId,
      sequenceId: seq.id,
      recipientId: { in: items.map((r) => r.id) },
      status: "UNKNOWN",
    },
    orderBy: { createdAt: "asc" },
    select: { recipientId: true, createdAt: true },
  });
  const unknownAt = new Map(unknown.map((s) => [s.recipientId, s.createdAt]));
  res.json({
    items: items.map((r) => ({ ...r, unknownSendAt: unknownAt.get(r.id) ?? null })),
    nextCursor,
  });
});

// ---------------------------------------------------------------------
// Launch / Pause / Resume
// ---------------------------------------------------------------------

const launchSchema = z.object({
  startAt: z.string().datetime().optional(),
  // Skip verification (testing only — not exposed to UI).
  skipVerification: z.boolean().optional(),
});

router.post(
  "/:id/launch",
  validateBody(launchSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof launchSchema>;

    const seq = await prisma.coldSequence.findFirst({
      where: { id: req.params.id, organizationId, deletedAt: null },
      include: { steps: { orderBy: { order: "asc" } } },
    });
    if (!seq) return res.status(404).json({ error: "not_found" });
    if (!coldSendingEnabled()) return res.status(409).json(COLD_EMAIL_OFF);
    if (seq.status === "RUNNING") return res.status(409).json({ error: "already_running" });
    if (!seq.steps.length) return res.status(400).json({ error: "no_steps" });

    const startAt = body.startAt ? new Date(body.startAt) : new Date();
    if (Number.isNaN(startAt.getTime())) {
      return res.status(400).json({ error: "invalid_startAt" });
    }

    const recipients = await prisma.coldRecipient.findMany({
      where: { sequenceId: seq.id, status: "PENDING" },
    });
    if (!recipients.length) return res.status(400).json({ error: "no_recipients" });

    let verified = 0;
    let rejected = 0;
    for (const r of recipients) {
      let verifyOk = true;
      let verifyResult: import("../lib/emailVerifier.js").VerificationResult = "VALID";
      if (!body.skipVerification) {
        const v = await verifyAndCache(r.email);
        verifyResult = v.result;
        verifyOk = isSendable(v.result);
      }
      if (verifyOk) {
        await prisma.coldRecipient.update({
          where: { id: r.id },
          data: {
            status: "ACTIVE",
            nextSendAt: startAt,
            verificationResult: verifyResult,
          },
        });
        verified++;
      } else {
        await prisma.coldRecipient.update({
          where: { id: r.id },
          data: {
            status: "SKIPPED",
            verificationResult: verifyResult,
          },
        });
        rejected++;
      }
    }

    const updated = await prisma.coldSequence.update({
      where: { id: seq.id },
      data: {
        status: "RUNNING",
        launchedAt: new Date(),
      },
    });

    await writeAuditLog(req, "COLD_SEQUENCE_LAUNCH", "ColdSequence", seq.id, {
      verified,
      rejected,
      startAt: startAt.toISOString(),
    });

    res.json({
      sequence: updated,
      verified,
      rejected,
    });
  },
);

router.post("/:id/pause", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const seq = await prisma.coldSequence.findFirst({
    where: { id: req.params.id, organizationId, deletedAt: null },
  });
  if (!seq) return res.status(404).json({ error: "not_found" });
  if (seq.status !== "RUNNING") {
    return res.status(409).json({ error: "invalid_status", status: seq.status });
  }
  const updated = await prisma.coldSequence.update({
    where: { id: seq.id },
    data: { status: "PAUSED" },
  });
  await writeAuditLog(req, "COLD_SEQUENCE_PAUSE", "ColdSequence", seq.id);
  res.json(updated);
});

router.post("/:id/resume", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const seq = await prisma.coldSequence.findFirst({
    where: { id: req.params.id, organizationId, deletedAt: null },
  });
  if (!seq) return res.status(404).json({ error: "not_found" });
  if (!coldSendingEnabled()) return res.status(409).json(COLD_EMAIL_OFF);
  if (seq.status !== "PAUSED") {
    return res.status(409).json({ error: "invalid_status", status: seq.status });
  }
  const updated = await prisma.coldSequence.update({
    where: { id: seq.id },
    data: { status: "RUNNING" },
  });
  await writeAuditLog(req, "COLD_SEQUENCE_RESUME", "ColdSequence", seq.id);
  res.json(updated);
});

// ---------------------------------------------------------------------
// Ad-hoc verification preview (UI helper, not the canonical pre-launch run)
// ---------------------------------------------------------------------

const verifyPreviewSchema = z.object({
  emails: z.array(z.string().email()).min(1).max(100),
});

router.post(
  "/_verify-preview",
  validateBody(verifyPreviewSchema),
  async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof verifyPreviewSchema>;
    const out = [];
    for (const email of body.emails) {
      out.push(await verifyAndCache(email));
    }
    res.json({ results: out });
  },
);

// ---------------------------------------------------------------------
// Spam-linter preview — Wave C. Used by the template editor for live
// feedback before the sequence is launched. Does NOT consume Gemini —
// purely heuristic.
// ---------------------------------------------------------------------

const lintPreviewSchema = z.object({
  subject: z.string().min(1).max(998),
  html: z.string().min(1).max(50000),
  isFirstStep: z.boolean().optional(),
});

// ---------------------------------------------------------------------
// Replies — Wave C. Read-only inbox for tenants. Mutating actions
// (resolve, mark handled, etc.) come later.
// ---------------------------------------------------------------------

router.get("/:id/replies", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { cursor, limit } = pageQuery(req.query);
  const seq = await prisma.coldSequence.findFirst({
    where: { id: req.params.id, organizationId, deletedAt: null },
    select: { id: true },
  });
  if (!seq) return res.status(404).json({ error: "not_found" });

  const { items, nextCursor } = await readPage(prisma.coldReply, {
    scope: { sequenceId: seq.id },
    by: "receivedAt",
    cursor,
    limit,
    // Without the texts, which can be long: the page shows the summary.
    select: {
      id: true, sequenceId: true, recipientId: true, sendId: true, fromEmail: true, subject: true,
      classification: true, summary: true, taskId: true, dealId: true, receivedAt: true, handled: true,
    },
  });
  const empty = await prisma.coldReply.findMany({
    where: { id: { in: items.map((r) => r.id) }, bodyText: "" },
    select: { id: true },
  });
  const withoutText = new Set(empty.map((r: { id: string }) => r.id));
  res.json({
    items: items.map((r) => ({ ...r, hasText: !withoutText.has(r.id) })),
    nextCursor,
  });
});

router.post(
  "/_lint-preview",
  validateBody(lintPreviewSchema),
  async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof lintPreviewSchema>;
    const result = lintColdEmail({
      subject: body.subject,
      html: body.html,
      isFirstStep: body.isFirstStep ?? false,
    });
    res.json(result);
  },
);

export default router;
