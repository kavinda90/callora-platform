import express, { Request, Response } from "express";
import { z } from "zod";
import { prisma, serverError } from "@callora/shared";
import {
  assertSpendCap,
  releaseSpendCap,
  SpendCapExceededError,
} from "../spendCap.js";
import {
  reportUsage,
  cancelSubscription, listOpenSubscriptions, removePaymentMethods,
  stripeErrorForLog,
  type MeterName,
} from "../services/stripe.js";
import { cancelOverdueSubscription } from "../services/overdue.js";
import { findTrialPayment } from "../services/trialPayment.js";

const router = express.Router();

const checkSchema = z.object({
  orgId: z.string().min(1),
  costCents: z.number().int().nonnegative(),
  /** What it is for. Counts only during a trial (CAL-076). */
  action: z.string().max(40).optional(),
});

/**
 * POST /internal/spend-cap/check
 *
 * Called by other services BEFORE incurring billable cost. On success the
 * counters are atomically incremented and a 200 is returned. On failure a 402
 * with cap details is returned. The caller is responsible for actually
 * spending the money — this endpoint reserves the budget.
 */
router.post("/spend-cap/check", async (req: Request, res: Response) => {
  const parsed = checkSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() });
  }
  try {
    const out = await assertSpendCap(parsed.data.orgId, parsed.data.costCents, parsed.data.action);
    return res.json(out);
  } catch (err: any) {
    if (err instanceof SpendCapExceededError) {
      return res.status(402).json({
        error: "spend_cap_exceeded",
        scope: err.scope,
        capCents: err.capCents,
        currentCents: err.currentCents,
        attemptedCents: err.attemptedCents,
      });
    }
    return serverError(res, err);
  }
});

const HOUR_MS = 60 * 60 * 1000;
const releaseSchema = z.object({
  orgId: z.string().min(1),
  // For single emails: a wrong call can't undo much.
  costCents: z.number().int().positive().max(100),
  reservedAt: z.coerce.date().refine((at) => Math.abs(Date.now() - at.getTime()) < HOUR_MS, "not recent"),
});

/**
 * POST /internal/spend-cap/release  (CAL-188)
 *
 * Gives a reservation back for something that certainly didn't happen. Not safe
 * to repeat: a caller that gets no answer must leave it reserved.
 */
router.post("/spend-cap/release", async (req: Request, res: Response) => {
  const parsed = releaseSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "invalid_body" });
  try {
    await releaseSpendCap(parsed.data.orgId, parsed.data.costCents, parsed.data.reservedAt);
    return res.json({ ok: true });
  } catch (err: unknown) {
    console.error("[/internal/spend-cap/release] failed:", err instanceof Error ? err.name : "unknown");
    return res.status(500).json({ error: "internal_error" });
  }
});

const usageSchema = z.object({
  orgId: z.string().min(1),
  meter: z.enum(["call_minutes", "leads_qualified", "number_rental", "cold_email_sends"]),
  quantity: z.number().positive(),
  hourBucket: z.string().min(1),
});

/**
 * POST /internal/usage/report
 *
 * Direct passthrough to Stripe metered usage. Idempotent via hourBucket.
 * Other services may use this for ad-hoc reporting; the hourly cron worker
 * uses the function form directly.
 */
router.post("/usage/report", async (req: Request, res: Response) => {
  const parsed = usageSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() });
  }
  const { orgId, meter, quantity, hourBucket } = parsed.data;
  const result = await reportUsage(orgId, meter as MeterName, quantity, hourBucket);
  if (!result.ok) {
    return res.status(409).json({ error: "report_failed", reason: result.reason });
  }
  return res.json(result);
});

const cancelSchema = z.object({ orgId: z.string().min(1) });

/**
 * POST /internal/deletion/cancel-subscription  (CAL-070)
 *
 * Also removes the saved cards (CAL-121), once nothing can charge them any more.
 *
 * Called by crm-service while deleting an organisation. There is no login on this
 * route, so it does nothing unless the organisation is already marked for
 * deletion (`gdprDeletedAt`). Deliberately not `isOrgClosed`, which is also true
 * for an organisation that doesn't exist. Safe to repeat.
 */
router.post("/deletion/cancel-subscription", async (req: Request, res: Response) => {
  const parsed = cancelSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_body" });
  }
  const { orgId } = parsed.data;
  try {
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { gdprDeletedAt: true },
    });
    if (!org?.gdprDeletedAt) {
      return res.status(409).json({ error: "organization_not_marked_for_deletion" });
    }
    const sub = await prisma.subscription.findUnique({
      where: { organizationId: orgId },
      select: { stripeSubscriptionId: true, stripeCustomerId: true },
    });
    const ids = new Set(sub?.stripeSubscriptionId ? [sub.stripeSubscriptionId] : []);
    if (sub?.stripeCustomerId) {
      for (const open of await listOpenSubscriptions(sub.stripeCustomerId)) ids.add(open.id);
    }
    for (const id of ids) await cancelSubscription(id);
    const setup = await prisma.tenantProvisioning.findUnique({
      where: { organizationId: orgId },
      select: { stripeCustomerId: true },
    });
    for (const customer of new Set([sub?.stripeCustomerId, setup?.stripeCustomerId])) {
      if (customer) await removePaymentMethods(customer);
    }
    return res.json({ cancelled: true });
  } catch (err) {
    console.error("[/internal/deletion/cancel-subscription] failed:", {
      orgId,
      ...stripeErrorForLog(err),
    });
    return res.status(502).json({ error: "cancel_failed" });
  }
});

/**
 * POST /internal/overdue/cancel-subscription  (CAL-125)
 *
 * Called by campaign-service before it closes a customer. It checks for itself
 * that they are overdue for 14 days, and does nothing otherwise. Safe to repeat.
 */
router.post("/overdue/cancel-subscription", async (req: Request, res: Response) => {
  const parsed = cancelSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "invalid_body" });
  try {
    return res.json({ result: await cancelOverdueSubscription(parsed.data.orgId) });
  } catch (err) {
    console.error("[/internal/overdue/cancel-subscription] failed:", {
      orgId: parsed.data.orgId,
      ...stripeErrorForLog(err),
    });
    return res.status(502).json({ error: "cancel_failed" });
  }
});

/**
 * POST /internal/trial/payment  (CAL-076)
 *
 * Called by campaign-service before it pauses a trial that is over, and for paused
 * ones. Opens the account if Stripe has a payment. Changes nothing for anyone who
 * isn't on a free trial. Safe to repeat.
 */
router.post("/trial/payment", async (req: Request, res: Response) => {
  const parsed = cancelSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "invalid_body" });
  try {
    return res.json({ result: await findTrialPayment(parsed.data.orgId) });
  } catch (err) {
    console.error("[/internal/trial/payment] failed:", { orgId: parsed.data.orgId, ...stripeErrorForLog(err) });
    return res.status(502).json({ error: "check_failed" });
  }
});

export default router;
