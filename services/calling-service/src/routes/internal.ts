import express, { Request, Response } from "express";
import { isOrgBlocked, prisma } from "@callora/shared";
import { VapiService, VapiOrgConfig } from "../services/vapi.js";
import { numbersQueue } from "../lib/numberQueue.js";
import { requireInternalAuth } from "../middleware/internalAuth.js";
import { resolvePromptForCall, recordPromptTrial } from "../services/promptResolver.js";

const router = express.Router();

// All /internal endpoints require the shared internal token (if configured).
router.use(requireInternalAuth);

/* ---------------------------------------------------------------- */
/* Number provisioning (async via BullMQ)                           */
/* ---------------------------------------------------------------- */

/**
 * POST /internal/numbers/provision { orgId }
 * Enqueues a "provision" job. Idempotent — the worker no-ops if the org
 * already has an ACTIVE OrgVapiNumber.
 */
router.post("/numbers/provision", async (req: Request, res: Response) => {
  const { orgId, areaCode } = (req.body ?? {}) as {
    orgId?: string;
    areaCode?: string;
  };
  if (!orgId) return res.status(400).json({ error: "orgId required" });
  const cleanAreaCode =
    typeof areaCode === "string" && /^\d{3}$/.test(areaCode) ? areaCode : undefined;
  const job = await numbersQueue.add(
    "provision",
    { orgId, areaCode: cleanAreaCode },
    { jobId: `provision:${orgId}` }
  );
  res.status(202).json({ enqueued: true, jobId: job.id });
});

/**
 * POST /internal/numbers/release { orgId }
 * Enqueues a "release" job.
 */
router.post("/numbers/release", async (req: Request, res: Response) => {
  const { orgId } = (req.body ?? {}) as { orgId?: string };
  if (!orgId) return res.status(400).json({ error: "orgId required" });
  const job = await numbersQueue.add(
    "release",
    { orgId },
    { jobId: `release:${orgId}:${Date.now()}` }
  );
  res.status(202).json({ enqueued: true, jobId: job.id });
});

/**
 * POST /internal/numbers/pool { areaCode? }
 * Synchronously buys a new POOL number with the given area code.
 * Used by the platform-service admin pool-management UI.
 */
router.post("/numbers/pool", async (req: Request, res: Response) => {
  const { areaCode } = (req.body ?? {}) as { areaCode?: string };
  try {
    const { addPoolNumber } = await import("../services/numberProvisioner.js");
    const id = await addPoolNumber(areaCode);
    res.status(201).json({ id });
  } catch (err: any) {
    console.error("[/internal/numbers/pool] error:", {
      code: err?.code,
      message: err?.message,
    });
    res.status(500).json({ error: err?.message || "Failed to add pool number" });
  }
});

/**
 * POST /internal/numbers/pool/:id/rotate
 * Enqueues a rotate-one job for the given POOL row.
 */
router.post("/numbers/pool/:id/rotate", async (req: Request, res: Response) => {
  const { id } = req.params;
  const job = await numbersQueue.add(
    "rotate-one",
    { poolRowId: id },
    { jobId: `rotate-one:${id}:${Date.now()}` }
  );
  res.status(202).json({ enqueued: true, jobId: job.id });
});

/**
 * GET /internal/numbers/:orgId
 * Returns the org's currently assigned number (ACTIVE row only).
 */
router.get("/numbers/:orgId", async (req: Request, res: Response) => {
  const { orgId } = req.params;
  const row = await prisma.orgVapiNumber.findUnique({
    where: { organizationId: orgId },
  });
  if (!row) return res.status(404).json({ error: "no number for org" });
  res.json({
    organizationId: row.organizationId,
    vapiPhoneNumberId: row.vapiPhoneNumberId,
    e164: row.e164,
    status: row.status,
    areaCode: row.areaCode,
    provisionedAt: row.provisionedAt,
    releasedAt: row.releasedAt,
  });
});

/* ---------------------------------------------------------------- */
/* Legacy synchronous provisioning (kept for billing-service callers) */
/* ---------------------------------------------------------------- */

/**
 * POST /internal/provision-number — synchronous variant retained for
 * backwards compatibility. Prefer POST /internal/numbers/provision.
 */
router.post("/provision-number", async (req: Request, res: Response) => {
  const { organizationId } = (req.body ?? {}) as { organizationId?: string };
  if (!organizationId) {
    return res.status(400).json({ error: "organizationId is required" });
  }
  try {
    const { provisionDedicated } = await import(
      "../services/numberProvisioner.js"
    );
    const out = await provisionDedicated(organizationId);
    res.json({
      phoneNumberId: out.vapiPhoneNumberId,
      phoneNumber: out.e164,
      alreadyProvisioned: out.alreadyProvisioned,
    });
  } catch (err: any) {
    console.error("[/internal/provision-number] error:", {
      code: err?.code,
      message: err?.message,
    });
    res.status(500).json({ error: "Phone number provisioning failed" });
  }
});

/* ---------------------------------------------------------------- */
/* Place a call                                                     */
/* ---------------------------------------------------------------- */

/**
 * POST /internal/call
 * Body: { leadId, organizationId, aiCallerName, aiCallerCompany,
 *         aiCallerPhone, aiSystemPrompt? }
 * Returns: { callLogId, vapiCallId }
 */
router.post("/call", async (req: Request, res: Response) => {
  try {
    const {
      leadId,
      organizationId,
      aiCallerName,
      aiCallerCompany,
      aiCallerPhone,
      aiSystemPrompt,
      industry,
      persona,
      promptPrefix,
    } = req.body || {};

    if (!leadId || !organizationId) {
      return res.status(400).json({
        error: "Missing required fields: leadId, organizationId",
      });
    }

    const lead = await prisma.lead.findFirst({
      where: { id: leadId, organizationId },
      include: { campaign: { select: { name: true } } },
    });
    if (!lead) {
      return res.status(404).json({ error: "Lead not found for organization" });
    }
    // A demo call assumes consent for itself only (CAL-093).
    if (lead.campaign?.name === "__DEMO__") {
      return res.status(451).json({
        error: "consent_required",
        message: "Demo contacts can only be called from the demo page",
        reason: "NO_CONSENT",
        leadId: lead.id,
      });
    }
    if (!lead.phone) {
      return res.status(400).json({ error: "Lead has no phone number" });
    }

    // Wave F3 — resolve a PromptVariant for (industry, persona). Falls
    // back to the caller-supplied aiSystemPrompt when the org has no
    // ACTIVE variants in any matching bucket.
    const resolvedIndustry = (industry as string | undefined) ?? lead.industry ?? null;
    const resolved = await resolvePromptForCall({
      organizationId,
      industry: resolvedIndustry,
      persona: (persona as string | undefined) ?? null,
      fallbackPrompt: aiSystemPrompt ?? null,
    });
    const finalPrompt =
      (typeof promptPrefix === "string" ? promptPrefix : "") + (resolved.body ?? "");

    const orgConfig: VapiOrgConfig = {
      aiCallerName: aiCallerName || "Alex",
      aiCallerCompany: aiCallerCompany || "Callora",
      aiCallerPhone: aiCallerPhone || "",
      aiSystemPrompt: finalPrompt || null,
    };

    const vapi = new VapiService();
    const { vapiCallId } = await vapi.initiateCall(
      lead.phone,
      lead.businessName,
      orgConfig,
      organizationId,
      lead.id
    );

    const callLog = await prisma.callLog.upsert({
      where: { vapiCallId },
      update: { leadId: lead.id, status: "IN_PROGRESS" },
      create: {
        leadId: lead.id,
        duration: 0,
        status: "IN_PROGRESS",
        vapiCallId,
      },
    });

    if (resolved.variantId) {
      await recordPromptTrial({
        organizationId,
        variantId: resolved.variantId,
        vapiCallId,
        callLogId: callLog.id,
        leadId: lead.id,
        industry: resolvedIndustry,
        persona: (persona as string | undefined) ?? null,
      });
    }

    // Wave F7 — stamp campaign + variant + outbound area-code on CallLog
    // for the cost rollup. campaignId is best-effort (we don't track it
    // here today; the campaign worker can backfill via leadId.campaignId).
    try {
      const leadRow = await prisma.lead.findUnique({
        where: { id: lead.id },
        select: { campaignId: true, phone: true },
      });
      const digits = (leadRow?.phone ?? "").replace(/[^0-9]/g, "");
      const areaCode = digits.length === 11 ? digits.slice(1, 4) : digits.slice(0, 3);
      await prisma.callLog.update({
        where: { id: callLog.id },
        data: {
          campaignId: leadRow?.campaignId ?? null,
          promptVariantId: resolved.variantId ?? null,
          outboundAreaCode: areaCode || null,
        },
      });
    } catch {
      /* attribution stamp is non-fatal */
    }

    return res.json({ callLogId: callLog.id, vapiCallId, promptVariantId: resolved.variantId });
  } catch (err: any) {
    if (err?.name === "QuotaExceededError") {
      return res.status(429).json({
        error: "quota_exceeded",
        message: err.message,
        kind: err.kind,
        current: err.current,
        limit: err.limit,
        units: err.units,
        ...(err.blocked && { blocked: true }),
      });
    }
    if (err?.name === "TrialCallCapExceededError") {
      return res.status(429).json({
        error: "trial_call_cap_exceeded",
        message: err.message,
        cap: err.cap,
      });
    }
    if (err?.name === "ConsentRequiredError") {
      return res.status(451).json({
        error: "consent_required",
        message: err.message,
        reason: err.reason,
        leadId: err.leadId,
      });
    }
    if (err?.name === "DNCBlockedError") {
      return res.status(451).json({
        error: "dnc_blocked",
        message: err.message,
        source: err.source,
        leadId: err.leadId,
      });
    }
    if (err?.name === "NoAvailableNumberError") {
      return res.status(503).json({
        error: "no_available_number",
        message: err.message,
      });
    }
    if (err?.name === "NumberNotProvisionedError") {
      return res.status(503).json({
        error: "number_not_provisioned",
        message: err.message,
      });
    }
    console.error("[/internal/call] error:", {
      code: err?.code,
      message: err?.message,
    });
    return res
      .status(500)
      .json({ error: err.message || "Failed to place call" });
  }
});

/* ---------------------------------------------------------------- */
/* Outreach call (Wave D bridge for notification-service)           */
/* ---------------------------------------------------------------- */

/**
 * POST /internal/outreach-call
 * Body: { organizationId, phone, prompt?, maxDurationSec?, vars?, source }
 * Returns: { callLogId, vapiCallId }
 *
 * Mirrors POST /internal/call but takes a raw phone (rather than a leadId)
 * — the recipient lives in OutreachRecipient, not Lead. Creates a Lead
 * stub on the fly so CallLog FK is satisfied and the call shows up in the
 * standard CRM views.
 *
 * The outreach orchestrator in notification-service reads `callLogId` from
 * the response and stamps it on `OutreachRecipient.lastCallLogId`.
 *
 * The completion callback (calling-service → notification-service /internal/
 * outreach/call-result) is fired by the Vapi webhook handler when the
 * disposition is determined — see services/calling-service/src/routes/
 * webhook.ts.
 */
router.post("/outreach-call", async (req: Request, res: Response) => {
  try {
    const {
      organizationId,
      phone,
      prompt,
      maxDurationSec,
      vars,
      source,
    } = (req.body ?? {}) as {
      organizationId?: string;
      phone?: string;
      prompt?: string;
      maxDurationSec?: number;
      vars?: Record<string, unknown>;
      source?: { kind?: string; recipientId?: string };
    };
    if (!organizationId || !phone) {
      return res
        .status(400)
        .json({ error: "organizationId and phone are required" });
    }

    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        id: true,
        aiCallerName: true,
        aiCallerCompany: true,
        aiCallerPhone: true,
        aiSystemPrompt: true,
        gdprDeletedAt: true,
      },
    });
    if (!org) return res.status(404).json({ error: "organization_not_found" });
    // Before the stub campaign and lead below are created (CAL-070, CAL-124).
    if (org.gdprDeletedAt || (await isOrgBlocked(organizationId))) {
      return res.status(429).json({
        error: "quota_exceeded",
        message: org.gdprDeletedAt ? "Organization is closed" : "Organization is blocked",
        blocked: true,
      });
    }

    // Find-or-create a transient Lead to anchor the CallLog FK. Reuses an
    // existing Lead if the (phone, org) tuple already has one — avoids
    // CRM clutter on repeated outreach to the same person.
    // A demo call assumes consent for itself only, so never reuse its lead.
    let lead = await prisma.lead.findFirst({
      where: { organizationId, phone, campaign: { name: { not: "__DEMO__" } } },
      select: { id: true, businessName: true },
    });
    if (!lead) {
      // Need a campaign to satisfy Lead's required campaignId. Use (or
      // create) a system-owned "outreach" campaign per org.
      let campaign = await prisma.campaign.findFirst({
        where: { organizationId, name: "__outreach__" },
        select: { id: true },
      });
      if (!campaign) {
        campaign = await prisma.campaign.create({
          data: {
            organizationId,
            name: "__outreach__",
            type: "AI",
            status: "RUNNING",
          },
          select: { id: true },
        });
      }
      const fallbackName =
        (vars?.businessName as string | undefined) ??
        (vars?.firstName as string | undefined) ??
        phone;
      lead = await prisma.lead.create({
        data: {
          organizationId,
          campaignId: campaign.id,
          businessName: String(fallbackName),
          phone,
        },
        select: { id: true, businessName: true },
      });
    }

    const orgConfig: VapiOrgConfig = {
      aiCallerName: org.aiCallerName || "Alex",
      aiCallerCompany: org.aiCallerCompany || "Callora",
      aiCallerPhone: org.aiCallerPhone || "",
      aiSystemPrompt: prompt || org.aiSystemPrompt || null,
    };

    const vapi = new VapiService();
    const { vapiCallId } = await vapi.initiateCall(
      phone,
      lead.businessName,
      orgConfig,
      organizationId,
      lead.id
    );

    const callLog = await prisma.callLog.upsert({
      where: { vapiCallId },
      update: { leadId: lead.id, status: "IN_PROGRESS" },
      create: {
        leadId: lead.id,
        duration: 0,
        status: "IN_PROGRESS",
        vapiCallId,
      },
    });

    // Tag the outreach recipient on the call log via summary header for the
    // webhook to find when reporting back. We use a deterministic prefix the
    // webhook can pattern-match without a schema change.
    if (source?.kind === "outreach" && source.recipientId) {
      await prisma.callLog.update({
        where: { id: callLog.id },
        data: {
          summary: `__outreach_recipient__:${source.recipientId}\n` +
            `prompt: ${(prompt ?? "").slice(0, 500)}`,
        },
      });
    }

    void maxDurationSec; // currently advisory — Vapi enforces via assistant config

    return res.json({ callLogId: callLog.id, vapiCallId });
  } catch (err: unknown) {
    const e = err as { name?: string; message?: string; blocked?: boolean };
    if (e?.name === "QuotaExceededError") {
      return res.status(429).json({
        error: "quota_exceeded",
        message: e.message,
        ...(e.blocked && { blocked: true }),
      });
    }
    if (e?.name === "ConsentRequiredError") {
      return res.status(451).json({ error: "consent_required", message: e.message });
    }
    if (e?.name === "DNCBlockedError") {
      return res.status(451).json({ error: "dnc_blocked", message: e.message });
    }
    if (e?.name === "NoAvailableNumberError") {
      return res
        .status(503)
        .json({ error: "no_available_number", message: e.message });
    }
    // Name and message only: a vendor error object can carry the request headers.
    console.error("[/internal/outreach-call] error:", e?.name, e?.message);
    return res.status(500).json({ error: e?.message || "outreach_call_failed" });
  }
});

export default router;
