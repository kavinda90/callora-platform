import express, { Request, Response } from "express";
import { z } from "zod";
import { prisma, serverError } from "@callora/shared";
import { authenticate, requireRole, AuthRequest } from "../middleware/requireAuth.js";

const router = express.Router();

router.use(authenticate);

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
  aiSystemPrompt: z.string().trim().max(2000).optional().nullable(),
});

// PATCH /api/settings/ai-caller
router.patch("/ai-caller", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;

  const parsed = aiCallerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const { aiCallerName, aiCallerCompany, aiCallerPhone, aiSystemPrompt } = parsed.data;

  try {
    const updated = await prisma.organization.update({
      where: { id: organizationId },
      data: {
        aiCallerName,
        aiCallerCompany,
        aiCallerPhone: aiCallerPhone ?? "",
        aiSystemPrompt:
          aiSystemPrompt && aiSystemPrompt.length > 0 ? aiSystemPrompt : null,
      },
      select: {
        aiCallerName: true,
        aiCallerCompany: true,
        aiCallerPhone: true,
        aiSystemPrompt: true,
      },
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
  const { organizationId } = (req as AuthRequest).user!;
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

  try {
    const orgUpdate: Record<string, unknown> = {};
    if (onboardingStep !== undefined) orgUpdate.onboardingStep = onboardingStep;
    if (aiCallerName !== undefined) orgUpdate.aiCallerName = aiCallerName;
    if (aiCallerCompany !== undefined) orgUpdate.aiCallerCompany = aiCallerCompany;
    if (aiCallerPhone !== undefined) orgUpdate.aiCallerPhone = aiCallerPhone;
    if (aiSystemPrompt !== undefined)
      orgUpdate.aiSystemPrompt = aiSystemPrompt && aiSystemPrompt.length > 0 ? aiSystemPrompt : null;

    if (Object.keys(orgUpdate).length > 0) {
      await prisma.organization.update({ where: { id: organizationId }, data: orgUpdate });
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

// PATCH /api/settings/team/:userId/role — ADMIN only
router.patch("/team/:userId/role", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const { organizationId, userId: callerId } = (req as AuthRequest).user!;
  const { role } = req.body;

  if (!["ADMIN", "MEMBER", "VIEWER"].includes(role)) {
    return res.status(400).json({ error: "Invalid role. Must be ADMIN, MEMBER, or VIEWER" });
  }

  type Tx = Pick<typeof prisma, "$queryRaw" | "user" | "publicApiKey" | "organization" | "auditLog">;
  const result = await prisma.$transaction(async (tx: Tx) => {
    // One role change at a time per customer, or two admins could remove each other.
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR NO KEY UPDATE`;
    const caller = await tx.user.findFirst({ where: { id: callerId, organizationId, role: "ADMIN" }, select: { id: true } });
    if (!caller) return { status: 403, body: { error: "Forbidden" } };
    const target = await tx.user.findFirst({ where: { id: req.params.userId, organizationId } });
    if (!target) return { status: 404, body: { error: "User not found" } };
    // No change: don't revoke the user's sessions for nothing.
    if (target.role === role) {
      return { status: 200, body: { id: target.id, name: target.name, email: target.email, role: target.role } };
    }
    const losesAdmin = target.role === "ADMIN";
    if (losesAdmin && (await tx.user.count({ where: { organizationId, role: "ADMIN" } })) <= 1) {
      return { status: 400, body: { error: "Cannot demote the last admin" } };
    }

    // Role checks across services trust the `role` claim in the JWT (valid for 7 days),
    // so a role change must revoke the user's existing tokens. Bumping tokenVersion makes
    // every requireAuth reject them; the user signs in again with the new role. (CAL-021)
    const user = await tx.user.update({
      where: { id: target.id },
      data: { role, tokenVersion: { increment: 1 } },
      select: { id: true, name: true, email: true, role: true },
    });
    // Keys and the Zapier token work without signing in, so they would outlast the role
    // (CAL-077). On promotion too: a key left from an earlier time as admin must not revive.
    const keys = await tx.publicApiKey.updateMany({
      where: { organizationId, createdById: target.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    // A new token is made when an admin next asks for the Zapier address.
    const zapier = losesAdmin
      ? await tx.organization.updateMany({
          where: { id: organizationId, zapierTriggerToken: { not: null } },
          data: { zapierTriggerToken: null },
        })
      : { count: 0 };
    await tx.auditLog.create({
      data: {
        actorType: "TENANT_USER",
        actorId: callerId,
        organizationId,
        targetOrganizationId: organizationId,
        action: "TEAM_ROLE_CHANGED",
        entity: "User",
        entityId: target.id,
        target: target.id,
        metadata: { from: target.role, to: role, apiKeysRevoked: keys.count, zapierTokenRemoved: zapier.count > 0 },
      },
    });
    return { status: 200, body: user };
  });

  res.status(result.status).json(result.body);
});

export default router;
