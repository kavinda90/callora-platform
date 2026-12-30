import express, { Request, Response } from "express";
import { z } from "zod";
import { customerAudit, prisma, serverError } from "@callora/shared";
import { authenticate, requireRole, AuthRequest } from "../middleware/requireAuth.js";
import { changeRole, removeMember } from "../services/team.js";

const router = express.Router();

router.use(authenticate);

const CALLER_FIELDS = { aiCallerName: true, aiCallerCompany: true, aiCallerPhone: true, aiSystemPrompt: true } as const;
type CallerSettings = Record<keyof typeof CALLER_FIELDS, string | null>;
type Tx = Pick<typeof prisma, "$queryRaw" | "organization" | "auditLog">;

/**
 * Saves the settings with a row in the customer's audit log, or neither (CAL-278).
 * The names are said on every call, so the row has them before and after. Of the
 * script and the phone number it only says that they changed.
 */
function saveOrganization(user: NonNullable<AuthRequest["user"]>, data: Partial<CallerSettings> & { onboardingStep?: string }): Promise<CallerSettings> {
  const { organizationId } = user;
  return prisma.$transaction(async (tx: Tx) => {
    // Two changes at once: each row then has what was really there before.
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR NO KEY UPDATE`;
    const before: CallerSettings | null = await tx.organization.findUnique({ where: { id: organizationId }, select: CALLER_FIELDS });
    const after: CallerSettings = await tx.organization.update({ where: { id: organizationId }, data, select: CALLER_FIELDS });
    const fields = (Object.keys(CALLER_FIELDS) as (keyof CallerSettings)[]).filter(
      (field) => data[field] !== undefined && (before?.[field] ?? "") !== (after[field] ?? "")
    );
    if (fields.length > 0) {
      const names = fields.filter((field) => field === "aiCallerName" || field === "aiCallerCompany");
      const diff = { fields, ...Object.fromEntries(names.map((field) => [field, { from: before?.[field] ?? null, to: after[field] }])) };
      await tx.auditLog.create({
        data: { ...customerAudit(user, { diff }), action: "AI_CALLER_UPDATE", entity: "Organization", entityId: organizationId },
      });
    }
    return after;
  });
}

// GET /api/settings/ai-caller
router.get("/ai-caller", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        aiCallerName: true,
        aiCallerCompany: true,
        aiCallerPhone: true,
        aiSystemPrompt: true,
      },
    });
    if (!org) return res.status(404).json({ error: "Organization not found" });
    res.json(org);
  } catch (error) {
    serverError(res, error);
  }
});

const aiCallerSchema = z.object({
  aiCallerName: z.string().trim().min(1, "Caller name is required").max(50),
  aiCallerCompany: z.string().trim().min(1, "Company name is required").max(100),
  aiCallerPhone: z.string().trim().max(40).optional().default(""),
  // As long as at sign-up.
  aiSystemPrompt: z.string().trim().max(5000).optional().nullable(),
});

// PATCH /api/settings/ai-caller
router.patch("/ai-caller", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const parsed = aiCallerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const { aiCallerName, aiCallerCompany, aiCallerPhone, aiSystemPrompt } = parsed.data;
  // Without a script nobody can be called, and the starter text is only a start (CAL-297).
  if (!aiSystemPrompt) {
    return res.status(400).json({ error: "script_missing", explanation: "Write a script for your AI caller first. Without one, nobody can be called." });
  }
  if (/\[what you (offer|want from the call)\]/i.test(aiSystemPrompt)) {
    return res.status(400).json({ error: "script_unfinished", explanation: "Replace the parts in [brackets] in your script first." });
  }

  try {
    const updated = await saveOrganization((req as AuthRequest).user!, {
      aiCallerName,
      aiCallerCompany,
      aiCallerPhone: aiCallerPhone ?? "",
      aiSystemPrompt,
    });
    res.json(updated);
  } catch (error) {
    serverError(res, error);
  }
});

// GET /api/settings — returns onboarding fields + aiCaller config.
// NOTE: As of the compact-platform migration (2026-05-01), tenant-scoped
// 3rd-party API keys (Google Maps, Gemini, Vapi) are no longer stored per-org;
// the platform manages those credentials centrally. The legacy `ApiKey` model
// has been removed from the schema.
router.get("/", async (req: Request, res: Response) => {
  const { organizationId, userId } = (req as AuthRequest).user!;

  try {
    const [org, user] = await Promise.all([
      prisma.organization.findUnique({
        where: { id: organizationId },
        select: {
          onboardingStep: true,
          aiCallerName: true,
          aiCallerCompany: true,
          aiCallerPhone: true,
          aiSystemPrompt: true,
          vapiPhoneNumber: true,
        },
      }),
      prisma.user.findUnique({
        where: { id: userId },
        select: { emailVerified: true },
      }),
    ]);

    res.json({
      onboardingStep: org?.onboardingStep ?? "verify_email",
      emailVerified: user?.emailVerified ?? false,
      aiCallerName: org?.aiCallerName ?? null,
      aiCallerCompany: org?.aiCallerCompany ?? null,
      aiCallerPhone: org?.aiCallerPhone ?? null,
      aiSystemPrompt: org?.aiSystemPrompt ?? null,
      vapiPhoneNumber: org?.vapiPhoneNumber ?? null,
    });
  } catch (error) {
    serverError(res, error);
  }
});

// POST /api/settings — DEPRECATED. Tenant-scoped API keys are no longer
// supported under the compact-platform model. Returns 410 Gone so legacy
// frontends fail loudly rather than silently dropping submitted credentials.
router.post("/", async (_req: Request, res: Response) => {
  res.status(410).json({
    error: "TENANT_API_KEYS_REMOVED",
    message:
      "Tenant-supplied API keys (Google Maps, Gemini, Vapi) are no longer accepted. The platform now manages these credentials centrally.",
  });
});

// PATCH /api/settings — update onboarding step, aiCaller config, or both
router.patch("/", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const {
    onboardingStep,
    aiCallerName,
    aiCallerCompany,
    aiCallerPhone,
    aiSystemPrompt,
  } = req.body as {
    onboardingStep?: string;
    aiCallerName?: string;
    aiCallerCompany?: string;
    aiCallerPhone?: string;
    aiSystemPrompt?: string | null;
  };

  // Both are spoken at the start of every call (CAL-294).
  if (aiCallerName !== undefined && (typeof aiCallerName !== "string" || aiCallerName.length > 50)) {
    return res.status(400).json({ error: "The caller name can have at most 50 characters" });
  }
  if (aiCallerCompany !== undefined && (typeof aiCallerCompany !== "string" || aiCallerCompany.length > 100)) {
    return res.status(400).json({ error: "The company name can have at most 100 characters" });
  }

  try {
    const orgUpdate: Record<string, unknown> = {};
    if (onboardingStep !== undefined) orgUpdate.onboardingStep = onboardingStep;
    if (aiCallerName !== undefined) orgUpdate.aiCallerName = aiCallerName;
    if (aiCallerCompany !== undefined) orgUpdate.aiCallerCompany = aiCallerCompany;
    if (aiCallerPhone !== undefined) orgUpdate.aiCallerPhone = aiCallerPhone;
    if (aiSystemPrompt !== undefined)
      orgUpdate.aiSystemPrompt = aiSystemPrompt && aiSystemPrompt.length > 0 ? aiSystemPrompt : null;

    if (Object.keys(orgUpdate).length > 0) {
      await saveOrganization((req as AuthRequest).user!, orgUpdate);
    }

    res.json({ success: true });
  } catch (error) {
    serverError(res, error);
  }
});

// GET /api/settings/team
router.get("/team", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;

  const users = await prisma.user.findMany({
    where: { organizationId },
    select: { id: true, name: true, email: true, role: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });

  res.json(users);
});

const roleSchema = z.object({ role: z.enum(["ADMIN", "MEMBER", "VIEWER"]) });

// PATCH /api/settings/team/:userId/role — ADMIN only
router.patch("/team/:userId/role", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const user = (req as AuthRequest).user!;
  const { organizationId, userId: callerId } = user;
  const operator = "impersonatedBy" in user ? { impersonatedBy: String(user.impersonatedBy) } : {};
  const parsed = roleSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid role. Must be ADMIN, MEMBER, or VIEWER" });
  }
  const { status, body } = await changeRole({ organizationId, callerId, userId: req.params.userId, ...operator }, parsed.data.role);
  res.status(status).json(body);
});

// DELETE /api/settings/team/:userId — ADMIN only (CAL-259)
router.delete("/team/:userId", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const user = (req as AuthRequest).user!;
  // It can't be undone, and the record would name the customer's admin.
  if ("impersonatedBy" in user) {
    return res.status(403).json({
      error: "IMPERSONATION_NOT_ALLOWED",
      message: "People can't be removed while signed in as this customer.",
    });
  }
  const { organizationId, userId: callerId } = user;
  const { status, body } = await removeMember({ organizationId, callerId, userId: req.params.userId });
  res.status(status).json(body);
});

export default router;
