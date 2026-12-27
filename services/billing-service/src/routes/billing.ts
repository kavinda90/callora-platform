import express, { Request, Response } from "express";
import type Stripe from "stripe";
import { z } from "zod";
import { prisma, isOrgClosed, internalHeaders, describeVendorError } from "@callora/shared";
import { authenticate, authenticateBilling, AuthRequest, requireRole } from "../middleware/requireAuth.js";
import { orgRateLimit } from "../lib/rateLimit.js";
import {
  createCheckoutSession,
  createCustomer,
  createPortalSession,
  verifyWebhook,
  ensureMeteredItems,
  ensureStripe,
  publicStripeMessage,
  stripeErrorForLog,
  clearMeterItemCacheForOrg,
  cancelSubscription,
  retrieveInvoice,
  retrieveSubscription,
  listUnpaidInvoices,
} from "../services/stripe.js";
import {
  PAID_TIERS,
  PlanChangeRefused,
  changePlan,
  getPlanStatus,
  keepPlan,
  previewPlanChange,
  withdrawUnpaidChange,
} from "../services/planChange.js";
import { claimEvent, completeClaim, releaseClaim, type EventClaim } from "../lib/webhookEvents.js";
import { priceIds, syncSubscription } from "../lib/subscriptionSync.js";
import { declineTopup, grantTopup, recordTopupEvent } from "../lib/credits.js";
import { topUp } from "../services/topup.js";

const router = express.Router();

const checkoutSchema = z.object({ planTier: z.enum(PAID_TIERS) });
const planChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("downgrade"), planTier: z.enum(PAID_TIERS) }),
  z.object({
    kind: z.literal("upgrade"),
    planTier: z.enum(PAID_TIERS),
    prorationDate: z.number().int().positive(),
    amountDue: z.number().int().min(0),
  }),
]);

// JSON parser for non-webhook endpoints; webhook uses raw body (mounted in index.ts).
const jsonParser = express.json();


async function writeAudit(params: {
  actorType: "PLATFORM" | "TENANT" | "SYSTEM";
  actorId: string;
  organizationId?: string | null;
  action: string;
  target?: string;
  metadata?: Record<string, unknown>;
}) {
  try {
    await prisma.auditLog.create({
      data: {
        actorType: params.actorType,
        actorId: params.actorId,
        organizationId: params.organizationId ?? null,
        action: params.action,
        target: params.target,
        metadata: params.metadata as any,
      },
    });
  } catch (err) {
    console.error("auditLog write failed:", describeVendorError(err));
  }
}

async function sendNotification(template: string, to: string, organizationId: string, data: Record<string, unknown>) {
  const url = process.env.NOTIFICATION_SERVICE_URL;
  if (!url) {
    console.warn("[billing] NOTIFICATION_SERVICE_URL not set; skipping notification", template);
    return;
  }
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  // The io bundle asks for it on every /internal route once it is set.
  const token = process.env.INTERNAL_SERVICE_TOKEN;
  if (token) headers["x-internal-token"] = token;
  try {
    const res = await fetch(`${url}/internal/send-email`, {
      method: "POST",
      headers,
      body: JSON.stringify({ template, to, organizationId, data }),
    });
    if (!res.ok) {
      console.error(`[billing] notification-service returned ${res.status} for template=${template}`);
    }
  } catch (err) {
    console.error(`[billing] notification-service call failed for template=${template}:`, (err as Error)?.name);
  }
}

router.post(
  "/checkout",
  jsonParser,
  authenticate,
  requireRole("ADMIN"),
  orgRateLimit({ name: "billing-checkout", points: 10, duration: 60 }),
  async (req: Request, res: Response) => {
    const parsed = checkoutSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid plan" });

    const { organizationId, email } = (req as AuthRequest).user!;
    const plan = await prisma.plan.findUnique({
      where: { tier: parsed.data.planTier },
    });
    if (!plan) return res.status(404).json({ error: "Plan not found" });

    const stripeCustomerId = await findOrCreateStripeCustomer(organizationId, email, "subscription");
    const frontend = process.env.TENANT_APP_ORIGIN || "http://localhost:3000";
    const session = await createCheckoutSession({
      stripePriceId: plan.stripePriceId,
      organizationId,
      stripeCustomerId,
      successUrl: `${frontend}/billing?success=1`,
      cancelUrl: `${frontend}/billing?canceled=1`,
    });

    if (session) return res.json({ url: session.url });

    // A subscriber changes the plan or card there; a checkout would add a second one.
    const portal = await createPortalSession(stripeCustomerId, `${frontend}/billing`);
    res.json({ url: portal.url });
  }
);

router.post(
  "/portal",
  jsonParser,
  authenticateBilling,
  requireRole("ADMIN"),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const sub = await prisma.subscription.findUnique({ where: { organizationId } });
    // A pay-as-you-go organisation has its customer from the top-up only (CAL-101).
    const stripeCustomerId =
      sub?.stripeCustomerId ||
      (
        await prisma.tenantProvisioning.findUnique({
          where: { organizationId },
          select: { stripeCustomerId: true },
        })
      )?.stripeCustomerId;
    if (!stripeCustomerId)
      return res.status(400).json({ error: "No Stripe customer on file" });

    const frontend = process.env.TENANT_APP_ORIGIN || "http://localhost:3000";
    const session = await createPortalSession(
      stripeCustomerId,
      `${frontend}/billing`
    );
    res.json({ url: session.url });
  }
);

// ===========================================================================
// A subscriber changes plan (CAL-205, D-019).
// ===========================================================================

/** Runs `work` for the caller's organisation; a refusal carries its own text. */
const planRoute =
  (work: (req: Request, user: NonNullable<AuthRequest["user"]>) => Promise<object>) =>
  async (req: Request, res: Response) => {
    const user = (req as AuthRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json(await work(req, user));
    } catch (err) {
      if (err instanceof PlanChangeRefused) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      console.error("[billing] plan change failed:", { organizationId: user.organizationId, ...stripeErrorForLog(err) });
      res.status(502).json({
        error: "BILLING_PROVIDER_UNAVAILABLE",
        message: "We couldn't reach our payment provider. Please check your plan before you try again.",
      });
    }
  };
const planAdmin = [jsonParser, authenticate, requireRole("ADMIN")];
/** Only the customer may agree to a charge, not an operator signed in as them. */
const refuseImpersonation = (user: object) => {
  if ("impersonatedBy" in user) {
    throw new PlanChangeRefused(403, "IMPERSONATION_NOT_ALLOWED", "The plan can't be changed while signed in as this customer.");
  }
};
/** Writes the request before the work, and how it failed after it. */
async function audited<T>(user: NonNullable<AuthRequest["user"]>, action: string, metadata: Record<string, unknown>, work: () => Promise<T>) {
  const row = { actorType: "TENANT" as const, actorId: user.userId, organizationId: user.organizationId };
  await writeAudit({ ...row, action, metadata });
  try {
    return await work();
  } catch (err) {
    const reason = err instanceof PlanChangeRefused ? err.code : "unknown";
    await writeAudit({ ...row, action: "billing.plan.change_failed", metadata: { ...metadata, reason } });
    throw err;
  }
}
const invalidPlan = () => new PlanChangeRefused(400, "invalid_request", "Please choose a plan.");

router.get(
  "/plan",
  ...planAdmin,
  orgRateLimit({ name: "billing-plan", points: 60, duration: 60 }),
  planRoute((_req, user) => getPlanStatus(user.organizationId))
);

router.post(
  "/plan/preview",
  ...planAdmin,
  orgRateLimit({ name: "billing-plan-preview", points: 20, duration: 60 }),
  planRoute(async (req, user) => {
    const parsed = checkoutSchema.safeParse(req.body);
    if (!parsed.success) throw invalidPlan();
    return previewPlanChange(user.organizationId, parsed.data.planTier);
  })
);

router.post(
  "/plan/change",
  ...planAdmin,
  orgRateLimit({ name: "billing-plan-change", points: 5, duration: 60 }),
  planRoute(async (req, user) => {
    refuseImpersonation(user);
    const parsed = planChangeSchema.safeParse(req.body);
    if (!parsed.success) throw invalidPlan();
    const { planTier, ...confirmed } = parsed.data;
    return audited(user, "billing.plan.change_requested", { planTier, ...confirmed }, () =>
      changePlan(user.organizationId, planTier, confirmed)
    );
  })
);

router.post(
  "/plan/keep",
  ...planAdmin,
  orgRateLimit({ name: "billing-plan-change", points: 5, duration: 60 }),
  planRoute(async (_req, user) => {
    refuseImpersonation(user);
    await audited(user, "billing.plan.change_undone", {}, () => keepPlan(user.organizationId));
    return { ok: true };
  })
);

// ===========================================================================
// An overdue customer pays (CAL-071). Neither route may create a charge,
// payment intent, invoice, checkout session or subscription.
// ===========================================================================

router.get(
  "/owed",
  authenticateBilling,
  requireRole("ADMIN"),
  orgRateLimit({ name: "billing-owed", points: 30, duration: 60 }),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    res.setHeader("Cache-Control", "no-store");

    try {
      // Customer ids come from the organisation's own rows, never from the request.
      const [sub, provisioning] = await Promise.all([
        prisma.subscription.findUnique({
          where: { organizationId },
          select: { stripeCustomerId: true },
        }),
        prisma.tenantProvisioning.findUnique({
          where: { organizationId },
          select: { stripeCustomerId: true },
        }),
      ]);
      const stored = [sub?.stripeCustomerId, provisioning?.stripeCustomerId];
      const customerIds = [...new Set(stored.filter((id): id is string => Boolean(id)))];
      const lists = await Promise.all(customerIds.map(listUnpaidInvoices));

      res.json({
        // ISO times in UTC sort as text. Oldest first.
        invoices: lists.flatMap((l) => l.invoices).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
        hasMore: lists.some((l) => l.hasMore),
      });
    } catch (err) {
      console.error("[billing] owed failed:", { organizationId, ...stripeErrorForLog(err) });
      res.status(502).json({ error: "BILLING_PROVIDER_UNAVAILABLE" });
    }
  }
);

router.post(
  "/sync",
  authenticateBilling,
  requireRole("ADMIN"),
  orgRateLimit({ name: "billing-sync", points: 6, duration: 60 }),
  async (req: Request, res: Response) => {
    const { organizationId, userId } = (req as AuthRequest).user!;
    const orgStatus = async () =>
      (await prisma.organization.findUnique({ where: { id: organizationId }, select: { status: true } }))?.status;

    try {
      const [sub, before] = await Promise.all([
        prisma.subscription.findUnique({
          where: { organizationId },
          select: { stripeSubscriptionId: true },
        }),
        orgStatus(),
      ]);
      if (!sub?.stripeSubscriptionId) return res.json({ synced: false, orgStatus: before });

      // Only the status is re-read. Attaching metered items and buying or releasing
      // a number stay with the webhook.
      await syncSubscription(organizationId, sub.stripeSubscriptionId, "none");

      const after = await orgStatus();
      if (after !== before) {
        await writeAudit({
          actorType: "TENANT",
          actorId: userId,
          organizationId,
          action: "billing.sync",
          metadata: { from: before, to: after },
        });
      }
      res.json({ synced: true, orgStatus: after });
    } catch (err) {
      console.error("[billing] sync failed:", { organizationId, ...stripeErrorForLog(err) });
      res.status(502).json({ error: "BILLING_PROVIDER_UNAVAILABLE" });
    }
  }
);

// ===========================================================================
// Credits — pay-as-you-go top-up flow used by the onboarding wizard.
//
// Flow (frontend → these endpoints):
//   1. GET  /credits                  → { hasPaymentMethod, balanceCents }
//   2. POST /credits/setup-intent     → { clientSecret } (Stripe SetupIntent
//                                       on a find-or-create Customer)
//   3. <Stripe Elements collects card client-side and confirms the
//       SetupIntent, returning a paymentMethodId>
//   4. POST /credits/payment-method   { paymentMethodId } → attach + set
//                                       default + persist on TenantProvisioning
//   5. POST /credits/topup            { amountCents, key, firstTopUp? }
//                                       → PaymentIntent off_session, charged
//                                       once per key (services/topup.ts)
// ===========================================================================

/**
 * One Stripe customer per organisation, for checkout and top-ups (CAL-108). An
 * older organisation can have two: the checkout then needs the `subscription`'s,
 * and a top-up the one its `card` is saved with.
 */
async function findOrCreateStripeCustomer(
  organizationId: string,
  email: string,
  of: "subscription" | "card"
): Promise<string> {
  const topUpCustomer = async () =>
    (
      await prisma.tenantProvisioning.findUnique({ where: { organizationId }, select: { stripeCustomerId: true } })
    )?.stripeCustomerId;
  const [sub, forCard] = await Promise.all([
    prisma.subscription.findUnique({ where: { organizationId }, select: { stripeCustomerId: true } }),
    topUpCustomer(),
  ]);
  if (forCard) return (of === "subscription" && sub?.stripeCustomerId) || forCard;

  const stripeCustomerId = sub?.stripeCustomerId || (await createCustomer(organizationId, email));
  // The first of two requests wins, and both use its customer.
  await prisma.tenantProvisioning.upsert({ where: { organizationId }, create: { organizationId }, update: {} });
  await prisma.tenantProvisioning.updateMany({
    where: { organizationId, stripeCustomerId: null },
    data: { stripeCustomerId },
  });
  return (await topUpCustomer()) ?? stripeCustomerId;
}

router.get(
  "/credits",
  jsonParser,
  authenticate,
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;

    const [provisioning, ledger] = await Promise.all([
      prisma.tenantProvisioning.findUnique({ where: { organizationId } }),
      prisma.creditLedger.findUnique({ where: { organizationId } }),
    ]);

    res.json({
      hasPaymentMethod: Boolean(provisioning?.defaultPaymentMethodId),
      balanceCents: ledger?.balanceCents ?? 0,
    });
  }
);

router.post(
  "/credits/setup-intent",
  jsonParser,
  authenticate,
  requireRole("ADMIN"),
  async (req: Request, res: Response) => {
    const { organizationId, email } = (req as AuthRequest).user!;

    try {
      const stripe = await ensureStripe();
      const customerId = await findOrCreateStripeCustomer(organizationId, email, "card");
      const setupIntent = await stripe.setupIntents.create({
        customer: customerId,
        payment_method_types: ["card"],
        usage: "off_session",
        metadata: { organizationId },
      });

      res.json({ clientSecret: setupIntent.client_secret });
    } catch (err: any) {
      console.error("[billing] setup-intent failed:", stripeErrorForLog(err));
      res.status(500).json({ error: publicStripeMessage(err) });
    }
  }
);

router.post(
  "/credits/payment-method",
  jsonParser,
  authenticate,
  requireRole("ADMIN"),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const paymentMethodId = String(req.body?.paymentMethodId ?? "");
    if (!paymentMethodId) {
      return res.status(400).json({ error: "paymentMethodId is required" });
    }

    try {
      const stripe = await ensureStripe();
      const provisioning = await prisma.tenantProvisioning.findUnique({
        where: { organizationId },
      });
      if (!provisioning?.stripeCustomerId) {
        return res.status(400).json({
          error: "Run /credits/setup-intent first to bootstrap a Stripe customer",
        });
      }

      await stripe.paymentMethods.attach(paymentMethodId, {
        customer: provisioning.stripeCustomerId,
      });
      await stripe.customers.update(provisioning.stripeCustomerId, {
        invoice_settings: { default_payment_method: paymentMethodId },
      });

      await prisma.tenantProvisioning.update({
        where: { organizationId },
        data: { defaultPaymentMethodId: paymentMethodId },
      });

      res.json({ ok: true });
    } catch (err: any) {
      console.error("[billing] payment-method attach failed:", stripeErrorForLog(err));
      res.status(500).json({ error: publicStripeMessage(err) });
    }
  }
);

const topupSchema = z.object({
  amountCents: z.number().int().min(100).max(100_000),
});
const topupAttemptSchema = z.object({
  key: z.string().uuid(),
  firstTopUp: z.boolean().optional(),
});

router.post(
  "/credits/topup",
  jsonParser,
  authenticate,
  requireRole("ADMIN"),
  async (req: Request, res: Response) => {
    const parsed = topupSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid amountCents (100–100000)" });
    }
    const attempt = topupAttemptSchema.safeParse(req.body);
    // A page loaded before the key was introduced sends none.
    if (!attempt.success) {
      return res.status(400).json({ error: "topup_key_required", explanation: "Reload the page and try again." });
    }
    const { organizationId, userId } = (req as AuthRequest).user!;
    const { http, body } = await topUp({
      organizationId,
      userId,
      amountCents: parsed.data.amountCents,
      key: attempt.data.key,
      firstTopUp: attempt.data.firstTopUp ?? false,
    });
    res.status(http).json(body);
  }
);

// Webhook handler exported separately and mounted with raw body in index.ts (before express.json()).
export const webhookHandler = async (req: Request, res: Response) => {
  const sig = req.headers["stripe-signature"] as string;
  let event;
  try {
    event = await verifyWebhook(req.body as Buffer, sig);
  } catch (err: any) {
    console.error("stripe webhook verify failed:", stripeErrorForLog(err));
    return res.status(400).send("Webhook Error");
  }

  // Events we don't act on are not recorded, so that they can be sent again once
  // there is a handler for them.
  if (!HANDLED_EVENTS.has(event.type)) return res.json({ received: true });

  let claim: EventClaim;
  try {
    claim = await claimEvent(event);
  } catch (err) {
    console.error("stripe webhook claim failed:", stripeErrorForLog(err));
    return res.status(500).json({ error: "Webhook handler failed" });
  }
  if (claim.outcome === "done") return res.json({ received: true });
  // Not a success, so that Stripe tries again if the other delivery fails.
  if (claim.outcome === "busy") return res.status(409).json({ error: "Event is being processed" });

  try {
    const sendEmail = await handleStripeEvent(event);
    // Saved first: had saving failed after the email, Stripe's next delivery would
    // send it again (CAL-166).
    if (await completeClaim(event.id, claim.receivedAt)) await sendEmail?.();
    res.json({ received: true });
  } catch (err) {
    console.error("stripe webhook handler failed:", {
      eventId: event.id,
      eventType: event.type,
      ...stripeErrorForLog(err),
    });
    try {
      await releaseClaim(event.id, claim.receivedAt);
    } catch (releaseErr) {
      // The claim can then be taken over after 10 minutes.
      console.error("stripe webhook claim release failed:", stripeErrorForLog(releaseErr));
    }
    res.status(500).json({ error: "Webhook handler failed" });
  }
};

const HANDLED_EVENTS = new Set<string>([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.payment_failed",
  "payment_intent.succeeded",
  "payment_intent.payment_failed",
  "charge.refunded",
  "refund.failed",
  "charge.dispute.created",
]);

/** Sends an email once the event is saved. Never throws. */
type SendAfter = () => Promise<void>;

async function handleStripeEvent(event: Stripe.Event): Promise<SendAfter | undefined> {
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      const organizationId =
        session.metadata?.organizationId || session.client_reference_id;
      if (!organizationId) return;

      const stripeCustomerId = session.customer as string;
      const stripeSubscriptionId = session.subscription as string;

      if (await isOrgClosed(organizationId)) {
        await cancelLateSubscription(organizationId, stripeSubscriptionId);
        break;
      }
      if (!stripeSubscriptionId) return;

      const { kept, stripeStatus } = await syncSubscription(
        organizationId,
        stripeSubscriptionId,
        "checkout",
        stripeCustomerId
      );
      // Marked for deletion while we waited for Stripe: the deletion may have looked
      // for a subscription before this one was stored.
      if (await isOrgClosed(organizationId)) {
        await cancelLateSubscription(organizationId, stripeSubscriptionId);
        break;
      }
      if (!kept) break;
      await writeAudit({
        actorType: "SYSTEM",
        actorId: "stripe",
        organizationId,
        action: "billing.checkout.completed",
      });
      if (stripeStatus !== "active" && stripeStatus !== "trialing") break;

      // Auto-provision a dedicated Vapi phone number for this org.
      // Fire-and-forget — failure is logged but must not fail the webhook response
      // (Stripe requires a 200 within 30s).
      const callingServiceUrl = process.env.CALLING_SERVICE_URL;
      if (callingServiceUrl) {
        const updatedOrg = await prisma.organization.findUnique({
          where: { id: organizationId },
          select: { name: true, status: true },
        });
        // A payment doesn't lift a suspension, so nothing is bought for one.
        if (updatedOrg?.status === "SUSPENDED") break;
        fetch(`${callingServiceUrl}/internal/provision-number`, {
          method: "POST",
          headers: internalHeaders(),
          body: JSON.stringify({
            organizationId,
            orgName: updatedOrg?.name ?? organizationId,
          }),
        })
          .then(async (r) => {
            if (!r.ok) {
              const body = await r.text().catch(() => "");
              console.error(
                `[billing] provision-number returned ${r.status}: ${body}`
              );
            } else {
              const data = (await r.json().catch(() => ({}))) as { phoneNumber?: string };
              console.log(
                `[billing] phone provisioned for org ${organizationId}: ${data.phoneNumber}`
              );
            }
          })
          .catch((err) =>
            console.error("[billing] provision-number call failed:", describeVendorError(err))
          );
      } else {
        console.warn("[billing] CALLING_SERVICE_URL not set — skipping phone provisioning");
      }

      break;
    }
    case "customer.subscription.updated":
    case "customer.subscription.created": {
      const sub = event.data.object;
      const organizationId = sub.metadata?.organizationId;
      if (!organizationId) return;
      if (await isOrgClosed(organizationId)) {
        await cancelLateSubscription(organizationId, sub.id);
        break;
      }
      const saysActive = sub.status === "active";
      const before = event.data.previous_attributes as Partial<Stripe.Subscription> | undefined;
      const { kept, stripeStatus, subscriptionId } = await syncSubscription(
        organizationId,
        sub.id,
        saysActive ? "active" : "none",
        undefined,
        before?.status === "incomplete" ? [] : before?.items && priceIds({ items: before.items })
      );
      // As for a checkout: marked for deletion while we waited for Stripe.
      if (await isOrgClosed(organizationId)) {
        await cancelLateSubscription(organizationId, sub.id);
        break;
      }
      if (!kept) break;
      if (sub.pending_update) await withdrawUnpaidChange(sub.id);

      // Make sure all 3 metered items are attached, and refresh the in-memory
      // meter→subscriptionItem cache for this org.
      clearMeterItemCacheForOrg(organizationId);
      if (stripeStatus !== "canceled" && stripeStatus !== "incomplete_expired") {
        try {
          await ensureMeteredItems(subscriptionId, organizationId);
        } catch (err) {
          console.error(
            `[billing] ensureMeteredItems failed for org ${organizationId}:`,
            stripeErrorForLog(err)
          );
        }
      }

      if (saysActive && stripeStatus === "active") {
        // Provision a Vapi number if the org doesn't already have one.
        triggerProvisionNumber(organizationId).catch((err) =>
          console.error("[billing] provision trigger failed:", describeVendorError(err))
        );
      }
      break;
    }
    case "customer.subscription.deleted": {
      const sub = event.data.object;
      const organizationId = sub.metadata?.organizationId;
      if (!organizationId) return;
      if (await isOrgClosed(organizationId)) {
        // Only the deletion changes this organisation's status (CAL-070).
        await prisma.subscription.update({
          where: { organizationId },
          data: { status: "CANCELED" },
        });
        clearMeterItemCacheForOrg(organizationId);
        // Waited for: if it fails, the webhook answers 500 and Stripe delivers the
        // event again. Otherwise we would keep paying for the number.
        await releaseNumberOfClosedOrg(organizationId);
        break;
      }
      const { kept, stripeStatus } = await syncSubscription(organizationId, sub.id, "none");
      if (!kept || stripeStatus !== "canceled") break;
      clearMeterItemCacheForOrg(organizationId);
      // Release the dedicated Vapi number — fire and forget.
      triggerReleaseNumber(organizationId).catch((err) =>
        console.error("[billing] release trigger failed:", (err as Error)?.name)
      );
      break;
    }
    case "invoice.payment_failed": {
      return handlePaymentFailed(event.data.object);
    }
    // Success is final, so the event's own content can be trusted. A closed
    // organisation is credited too, with an audit row for an operator.
    case "payment_intent.succeeded": {
      await grantTopup(event.data.object);
      break;
    }
    case "payment_intent.payment_failed": {
      const { metadata, last_payment_error: error } = event.data.object;
      const { kind, organizationId, topupId } = metadata ?? {};
      if (kind !== "credits-topup" || !organizationId || !topupId) break;
      const message = error?.type === "card_error" ? error.message : undefined;
      await declineTopup(organizationId, topupId, { message, code: message ? error?.code : undefined });
      break;
    }
    // These change no balance: an operator decides.
    case "charge.refunded": {
      const charge = event.data.object;
      await recordTopupEvent(
        "credits.topup.refunded",
        charge.payment_intent,
        { amountRefundedCents: charge.amount_refunded },
        charge.metadata
      );
      break;
    }
    case "refund.failed": {
      const refund = event.data.object;
      await recordTopupEvent("credits.topup.refund_failed", refund.payment_intent, { amountCents: refund.amount });
      break;
    }
    case "charge.dispute.created": {
      const dispute = event.data.object;
      await recordTopupEvent("credits.topup.disputed", dispute.payment_intent, { amountCents: dispute.amount });
      break;
    }
  }
}

async function handlePaymentFailed(eventInvoice: Stripe.Invoice): Promise<SendAfter | undefined> {
  const stripeCustomerId = eventInvoice.customer as string | null;
  if (!stripeCustomerId) return;
  const sub = await prisma.subscription.findFirst({
    where: { stripeCustomerId },
    include: {
      organization: { include: { users: { where: { role: "ADMIN" } } } },
    },
  });
  if (!sub) return;
  const { organizationId } = sub;
  if (await isOrgClosed(organizationId)) return;

  // The event may be old: what counts is the invoice as it is now.
  const invoice = await retrieveInvoice(eventInvoice.id);
  const invoiceSubscriptionId =
    typeof invoice.subscription === "string" ? invoice.subscription : invoice.subscription?.id;
  // An invoice of another subscription, or of none (written by hand at Stripe,
  // CAL-144), doesn't change the stored one's status.
  const ofStored =
    !!invoiceSubscriptionId &&
    (!sub.stripeSubscriptionId || invoiceSubscriptionId === sub.stripeSubscriptionId);
  const isSettled = (i: Stripe.Invoice) => i.status === "paid" || i.status === "void";

  if (isSettled(invoice)) {
    // PAST_DUE can be left over from a delivery that failed after writing it.
    if (ofStored && sub.status === "PAST_DUE" && sub.stripeSubscriptionId) {
      await syncSubscription(organizationId, sub.stripeSubscriptionId, "none");
    }
    return;
  }

  // An upgrade that wasn't paid (CAL-205): the plan paid for goes on, nothing is overdue.
  if (ofStored && invoice.billing_reason === "subscription_update" && sub.stripeSubscriptionId) {
    const { status, pending_update } = await retrieveSubscription(sub.stripeSubscriptionId);
    if (pending_update) await withdrawUnpaidChange(sub.stripeSubscriptionId);
    if (status === "active") return;
  }

  if (ofStored) {
    const marked = await prisma.$transaction(async (tx: Pick<typeof prisma, "subscription" | "organization">) => {
      const { count } = await tx.subscription.updateMany({
        // A failed invoice doesn't bring a cancelled subscription back.
        where: { id: sub.id, organizationId, status: { not: "CANCELED" } },
        data: { status: "PAST_DUE" },
      });
      if (count === 0) return false;
      await tx.organization.updateMany({
        // Never over SUSPENDED or CANCELED, which PAST_DUE would open up. `notIn`
        // keeps PAST_DUE itself: each retry moves `updatedAt`, from which the trial
        // expiry worker counts its 14 days.
        where: { id: organizationId, gdprDeletedAt: null, status: { notIn: ["SUSPENDED", "CANCELED"] } },
        data: { status: "PAST_DUE" },
      });
      return true;
    });

    // Paid while we were writing: put back what Stripe has, and send no email.
    if (marked && isSettled(await retrieveInvoice(invoice.id))) {
      if (sub.stripeSubscriptionId) {
        await syncSubscription(organizationId, sub.stripeSubscriptionId, "none");
      }
      return;
    }
  }

  // It blocks nothing, so there is nothing to ask for.
  if (!ofStored) return;

  // As it is now, after the requests to Stripe. Only an overdue organisation can
  // pay in the app: a suspended or cancelled one must not be told to (CAL-143).
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { status: true, gdprDeletedAt: true },
  });
  if (org?.status !== "PAST_DUE" || org.gdprDeletedAt) return;
  const admin = sub.organization.users[0];
  if (admin?.email) {
    return () =>
      sendNotification("paymentFailed", admin.email, organizationId, {
        name: admin.name ?? "",
        billingUrl: `${process.env.TENANT_APP_ORIGIN || "http://localhost:3000"}/billing`,
      });
  }
}

// Stored by Stripe on a subscription we cancel here, so that a redelivery can
// still write the audit row if the first attempt failed after cancelling.
const LATE_CANCEL_COMMENT = "callora:organization-deleted";

/**
 * A payment or subscription event for an organisation that is being deleted:
 * cancel that subscription and record it, so an operator can decide on a refund
 * (D-011). Throws on any failure, so the webhook answers 500 and Stripe delivers
 * the event again. The claim on the event is then removed (CAL-026), so a
 * redelivery is processed in full.
 */
async function cancelLateSubscription(organizationId: string, subscriptionId?: string | null) {
  // `isOrgClosed` is also true for an unknown organisation. Never cancel for one:
  // the event may belong to another environment on the same Stripe account.
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { id: true },
  });
  if (!org) throw new Error(`unknown organization ${organizationId}`);
  if (!subscriptionId) return;

  let result;
  try {
    result = await cancelSubscription(subscriptionId, LATE_CANCEL_COMMENT);
  } catch (err) {
    console.error("[billing] late subscription cancel failed:", {
      organizationId,
      subscriptionId,
      ...stripeErrorForLog(err),
    });
    // A plain error: the handler logs what it catches.
    throw new Error("late subscription cancel failed");
  }
  if (!result.cancelledNow && result.comment !== LATE_CANCEL_COMMENT) return;

  const action = "GDPR_LATE_SUBSCRIPTION_CANCELLED";
  const recorded = await prisma.auditLog.findFirst({
    where: { organizationId, action, target: subscriptionId },
    select: { id: true },
  });
  if (recorded) return;
  // Not writeAudit: that swallows errors, and this row must not be lost.
  await prisma.auditLog.create({
    data: {
      actorType: "SYSTEM",
      actorId: "stripe",
      organizationId,
      action,
      target: subscriptionId,
    },
  });
}

/**
 * Release a deleted organisation's number (D-011). Other cancelled customers go
 * through `triggerReleaseNumber` below, which releases nothing today.
 */
async function releaseNumberOfClosedOrg(organizationId: string) {
  const callingServiceUrl = process.env.CALLING_SERVICE_URL;
  // Not a success: Stripe then delivers the event again, until it is set.
  if (!callingServiceUrl) throw new Error("CALLING_SERVICE_URL not set");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const token = process.env.INTERNAL_SERVICE_TOKEN;
  if (token) headers["x-internal-token"] = token;
  const r = await fetch(`${callingServiceUrl}/internal/numbers/release`, {
    method: "POST",
    headers,
    body: JSON.stringify({ orgId: organizationId }),
  });
  if (!r.ok) {
    throw new Error(`number release returned ${r.status}`);
  }
}

/**
 * POST to calling-service to provision a dedicated Vapi number for `orgId`.
 * Idempotent on the calling-service side.
 */
async function triggerProvisionNumber(organizationId: string) {
  const callingServiceUrl = process.env.CALLING_SERVICE_URL;
  if (!callingServiceUrl) {
    console.warn(
      "[billing] CALLING_SERVICE_URL not set — skipping number provision"
    );
    return;
  }
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { name: true, vapiPhoneNumberId: true, status: true },
  });
  if (org?.status === "SUSPENDED") return; // never buy one for a suspended organisation
  if (org?.vapiPhoneNumberId) return; // already has one
  const r = await fetch(`${callingServiceUrl}/internal/provision-number`, {
    method: "POST",
    headers: internalHeaders(),
    body: JSON.stringify({
      organizationId,
      orgName: org?.name ?? organizationId,
    }),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    console.error(
      `[billing] provision-number returned ${r.status}: ${body}`
    );
  }
}

/**
 * POST to calling-service to release a previously provisioned Vapi number.
 * Calling-service is expected to expose POST /internal/release-number;
 * if it does not, the call simply 404s and we log it.
 */
async function triggerReleaseNumber(organizationId: string) {
  const callingServiceUrl = process.env.CALLING_SERVICE_URL;
  if (!callingServiceUrl) return;
  try {
    const r = await fetch(`${callingServiceUrl}/internal/release-number`, {
      method: "POST",
      headers: internalHeaders(),
      body: JSON.stringify({ organizationId }),
    });
    if (!r.ok && r.status !== 404) {
      const body = await r.text().catch(() => "");
      console.error(
        `[billing] release-number returned ${r.status}: ${body}`
      );
    }
  } catch (err) {
    console.error("[billing] release-number call failed:", describeVendorError(err));
  }
}

export default router;
