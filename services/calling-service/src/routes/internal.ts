import express, { Request, Response } from "express";
import { z } from "zod";
import { isOrgBlocked, prisma } from "@callora/shared";
import { OutsideCallingHoursError } from "../compliance/callingHours.js";
import { VapiService, VapiOrgConfig } from "../services/vapi.js";
import { numbersQueue } from "../lib/numberQueue.js";
import { requireInternalAuth } from "../middleware/internalAuth.js";
import { resolvePromptForCall, recordPromptTrial } from "../services/promptResolver.js";
import { CallClaimRefused } from "../services/callClaim.js";
import { VapiBusyError, VapiCallError, VapiKeyUnavailableError } from "../services/vapiClient.js";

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

const callBody = z.object({
  leadId: z.string().min(1),
  organizationId: z.string().min(1),
  attempt: z.number().int().min(0).optional(),
  runId: z.string().min(1).optional(),
});

/** An outreach call must name its step, or there is nothing to claim. */
const outreachSource = z.object({
  kind: z.string().optional(),
  recipientId: z.string().min(1).optional(),
  sequenceId: z.string().min(1),
  step: z.number().int().min(0),
});

/**
 * CAL-081 — answers for a claim or a vendor request that did not end in a call.
 * False if the error is something else.
 */
function sendDialFailure(res: Response, err: unknown): boolean {
  if (err instanceof CallClaimRefused) {
    res.status(409).json({ error: err.code, ...(err.state && { state: err.state }) });
  } else if (err instanceof VapiKeyUnavailableError) {
    // Nothing was claimed or charged; the whole campaign has to wait.
    res.status(503).json({ error: "vendor_key_unavailable", message: err.message });
  } else if (err instanceof VapiBusyError) {
    res.status(503).json({ error: "vendor_busy" });
  } else if (err instanceof VapiCallError) {
    if (err.outcome === "unavailable") res.status(503).json({ error: "vendor_unavailable" });
    else if (err.outcome === "rejected") res.status(422).json({ error: "call_rejected" });
    else res.status(504).json({ error: "result_unknown" });
  } else if (err instanceof OutsideCallingHoursError) {
    res.status(409).json({ error: "outside_calling_hours", nextAt: err.nextAt.toISOString() });
  } else if ((err as Error | null)?.name === "SpendCapRefusedError") {
    res.status(429).json({ error: "spend_cap_exceeded" });
  } else if ((err as Error | null)?.name === "SpendCapCheckError") {
    // Nobody could say whether there is money left: ask again later (D-016).
    res.status(503).json({ error: "spend_cap_check_failed" });
  } else {
    return false;
  }
  return true;
}

/** Blocked only because a list could not be read: ask again later (CAL-165). */
const checkFailed = (err: { source?: unknown }) => String(err.source).startsWith("compliance_check_failed");

/**
 * POST /internal/call
 * Body: { leadId, organizationId, aiCallerName, aiCallerCompany,
 *         aiCallerPhone, aiSystemPrompt?, attempt?, runId? }
 *   attempt  the lead's `callAttempts` when the caller's run was made
 *   runId    the campaign's `jobId`, for a campaign run
 * Returns: { callLogId, vapiCallId }
 *   409 { error: "already_handled" | "duplicate" | "run_stopped", state? }
 *   409 { error: "outside_calling_hours", nextAt }: ask again then
 *   422 / 503 / 504: not sent for good / not sent, try later / unknown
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
    const parsed = callBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid leadId, organizationId, attempt or runId" });
    }
    const { attempt, runId } = parsed.data;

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
    // The context alone is no prompt: without one the call is refused below.
    const finalPrompt = resolved.body?.trim()
      ? (typeof promptPrefix === "string" ? promptPrefix : "") + resolved.body
      : null;

    const orgConfig: VapiOrgConfig = {
      aiCallerName: aiCallerName || "Alex",
      aiCallerCompany: aiCallerCompany || "Callora",
      aiCallerPhone: aiCallerPhone || "",
      aiSystemPrompt: finalPrompt,
    };

    const vapi = new VapiService();
    const { vapiCallId, callLogId } = await vapi.placeCall(
      lead.phone,
      lead.businessName,
      orgConfig,
      organizationId,
      lead.id,
      {
        kind: "lead",
        campaignId: lead.campaignId,
        // A caller without a number means the lead as it is now.
        attempt: attempt ?? lead.callAttempts,
        runId,
      }
    );

    if (resolved.variantId) {
      // The call is placed: a failure from here on must not look like a failed dial.
      await recordPromptTrial({
        organizationId,
        variantId: resolved.variantId,
        vapiCallId,
        callLogId,
        leadId: lead.id,
        industry: resolvedIndustry,
        persona: (persona as string | undefined) ?? null,
      }).catch((err: unknown) =>
        console.warn("[/internal/call] prompt trial not recorded:", (err as { code?: unknown }).code)
      );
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
        where: { id: callLogId },
        data: {
          campaignId: leadRow?.campaignId ?? null,
          promptVariantId: resolved.variantId ?? null,
          outboundAreaCode: areaCode || null,
        },
      });
    } catch {
      /* attribution stamp is non-fatal */
    }

    return res.json({ callLogId, vapiCallId, promptVariantId: resolved.variantId });
  } catch (err: any) {
    if (sendDialFailure(res, err)) return;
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
      if (checkFailed(err)) return res.status(503).json({ error: "compliance_check_failed" });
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
 * Body: { organizationId, phone, prompt?, maxDurationSec?, vars?,
 *         source: { kind, recipientId?, sequenceId, step } }
 *   step  the order of the sequence step; one number gets one call per step
 * Returns: { callLogId, vapiCallId }
 *   409 { error: "already_handled", state? }; 422 / 503 / 504 as /internal/call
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
      source?: unknown;
    };
    if (!organizationId || !phone) {
      return res
        .status(400)
        .json({ error: "organizationId and phone are required" });
    }
    const parsedSource = outreachSource.safeParse(source);
    if (!parsedSource.success) {
      return res.status(400).json({ error: "source.sequenceId and source.step are required" });
    }
    const { kind, recipientId, sequenceId, step } = parsedSource.data;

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
    const { vapiCallId, callLogId } = await vapi.placeCall(
      phone,
      lead.businessName,
      orgConfig,
      organizationId,
      lead.id,
      {
        kind: "outreach",
        sequenceId,
        step,
        recipientId,
        // Tags the recipient on the call log, with a fixed prefix the webhook
        // can match without a schema change.
        callLogSummary:
          kind === "outreach" && recipientId
            ? `__outreach_recipient__:${recipientId}\nprompt: ${(prompt ?? "").slice(0, 500)}`
            : undefined,
      }
    );

    void maxDurationSec; // currently advisory — Vapi enforces via assistant config

    return res.json({ callLogId, vapiCallId });
  } catch (err: unknown) {
    if (sendDialFailure(res, err)) return;
    const e = err as { name?: string; message?: string; blocked?: boolean; source?: unknown };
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
      if (checkFailed(e)) return res.status(503).json({ error: "compliance_check_failed" });
      return res.status(451).json({ error: "dnc_blocked", message: e.message, source: e.source });
    }
    if (e?.name === "NoAvailableNumberError") {
      return res
        .status(503)
        .json({ error: "no_available_number", message: e.message });
    }
    if (e?.name === "TrialCallCapExceededError") {
      return res.status(429).json({ error: "trial_call_cap_exceeded", message: e.message });
    }
    // Never the message: a database error can quote the phone number.
    console.error("[/internal/outreach-call] error:", e?.name, (err as { code?: unknown })?.code);
    return res.status(500).json({ error: "outreach_call_failed" });
  }
});

export default router;
