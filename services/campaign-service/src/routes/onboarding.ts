/**
 * Wave O2 — Onboarding + sandbox + templates.
 *
 *   GET  /api/onboarding/checklist          progress + next step
 *   POST /api/onboarding/sandbox            { enabled: boolean }
 *   GET  /api/onboarding/templates          list active templates
 *   POST /api/onboarding/templates/:slug/clone  → returns new Campaign
 */

import express, { type Request, type Response } from "express";
import { z } from "zod";
import { prisma } from "@callora/shared";
import { authenticate, AuthRequest, requireRole } from "../middleware/requireAuth.js";

const router = express.Router();
router.use(authenticate);

router.get("/checklist", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      sandboxMode: true,
      onboardingStep: true,
      vapiPhoneNumber: true,
      aiCallerName: true,
      aiCallerCompany: true,
      aiSystemPrompt: true,
      obFirstCampaignAt: true,
      obFirstCallAt: true,
      obFirstQualifiedAt: true,
      obInvitedTeamAt: true,
      subscription: { select: { plan: { select: { seatLimit: true } } } },
    },
  });
  if (!org) return res.status(404).json({ error: "org_not_found" });

  const userCount = await prisma.user.count({ where: { organizationId } });
  const canInvite = (org.subscription?.plan.seatLimit ?? 1) > 1;
  const items = [
    {
      key: "verify_email",
      label: "Verify your email",
      done: org.onboardingStep !== "verify_email",
    },
    {
      key: "configure_caller",
      label: "Set your AI caller persona",
      done: !!(org.aiCallerName && org.aiCallerCompany && org.aiSystemPrompt),
      href: "/settings",
    },
    {
      key: "first_campaign",
      label: "Create your first campaign",
      done: !!org.obFirstCampaignAt,
      href: "/campaigns/new",
    },
    {
      key: "first_call",
      label: "Place your first call",
      done: !!org.obFirstCallAt,
      href: "/campaigns",
    },
    {
      key: "first_qualified",
      label: "Get a qualified lead",
      done: !!org.obFirstQualifiedAt,
    },
    // A plan for one person can't invite anyone (CAL-259).
    ...(canInvite
      ? [{ key: "invite_team", label: "Invite a teammate", done: !!org.obInvitedTeamAt || userCount >= 2, href: "/settings/team" }]
      : []),
    {
      key: "go_live",
      label: "Switch off sandbox mode",
      done: !org.sandboxMode,
    },
  ];
  const total = items.length;
  const completed = items.filter((i) => i.done).length;
  res.json({
    sandboxMode: org.sandboxMode,
    onboardingStep: org.onboardingStep,
    completed,
    total,
    items,
  });
});

const sandboxSchema = z.object({ enabled: z.boolean() });
// Admins only: switched off, real calls start. (CAL-269)
router.post("/sandbox", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const user = (req as AuthRequest).user!;
  const { organizationId } = user;
  const parsed = sandboxSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  // Together: nobody goes live without a record of who did it. (CAL-274)
  await prisma.$transaction([
    prisma.organization.update({
      where: { id: organizationId },
      data: { sandboxMode: parsed.data.enabled },
    }),
    prisma.auditLog.create({
      data: {
        actorType: "TENANT_USER",
        actorId: user.userId,
        organizationId,
        targetOrganizationId: organizationId,
        action: "SANDBOX_MODE_CHANGED",
        entity: "Organization",
        entityId: organizationId,
        metadata: { enabled: parsed.data.enabled, ...("impersonatedBy" in user && { byOperator: true }) },
      },
    }),
  ]);
  res.json({ ok: true, sandboxMode: parsed.data.enabled });
});

router.get("/templates", async (_req: Request, res: Response) => {
  const items = await prisma.campaignTemplate.findMany({
    where: { active: true },
    orderBy: { name: "asc" },
  });
  res.json({ items });
});

router.post("/templates/:slug/clone", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const tpl = await prisma.campaignTemplate.findUnique({ where: { slug: req.params.slug } });
  if (!tpl || !tpl.active) return res.status(404).json({ error: "template_not_found" });
  const camp = await prisma.campaign.create({
    data: {
      organizationId,
      name: `${tpl.name} (template)`,
      type: "AI",
      prompt: tpl.sampleScript,
      status: "DRAFT",
    },
  });
  // Stamp first-campaign onboarding milestone if not set yet.
  await prisma.organization.updateMany({
    where: { id: organizationId, obFirstCampaignAt: null },
    data: { obFirstCampaignAt: new Date() },
  });
  res.status(201).json({ campaignId: camp.id });
});

export default router;
