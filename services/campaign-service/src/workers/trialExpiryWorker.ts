import { Job } from "bullmq";
import { NEVER_PAID, neverPaid, prisma, internalHeaders, describeVendorError, reportError } from "@callora/shared";

const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL!;
const BILLING_SERVICE_URL = process.env.BILLING_SERVICE_URL || "http://billing-service:4006";
const APP_URL = process.env.TENANT_APP_ORIGIN ?? "http://localhost:3000";
const PAST_DUE_GRACE_DAYS = 14;

async function audit(
  organizationId: string,
  action: string,
  metadata: Record<string, unknown>
) {
  try {
    await prisma.auditLog.create({
      data: {
        actorType: "SYSTEM",
        actorId: "trialExpiryWorker",
        organizationId,
        action,
        target: organizationId,
        metadata: metadata as any,
      },
    });
  } catch (err) {
    console.error("[trial-expiry] audit write failed:", describeVendorError(err));
  }
}

/**
 * Has billing-service cancel the subscription at Stripe (D-025). True if nothing there
 * can charge the customer any more; false if they have paid or are paying. Throws if
 * that isn't certain.
 */
const cancelledAtStripe = async (organizationId: string): Promise<boolean> =>
  (await askBilling("overdue/cancel-subscription", organizationId)) === "cancelled";

/** The `result` of billing-service, which asks Stripe. Throws if there is none. */
async function askBilling(path: string, organizationId: string): Promise<unknown> {
  const res = await fetch(`${BILLING_SERVICE_URL}/internal/${path}`, {
    method: "POST",
    headers: internalHeaders(),
    body: JSON.stringify({ orgId: organizationId }),
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  if (res.status !== 200) throw new Error(`billing-service answered ${res.status}`);
  const { result } = (await res.json()) as { result?: unknown };
  return result;
}

const changed = new Error("changed meanwhile");
type Tx = Pick<typeof prisma, "organization" | "subscription" | "auditLog">;

/** True if `work` was saved; false, with nothing saved, if it found that somebody else was first. */
async function unlessChanged(work: (tx: Tx) => Promise<void>): Promise<boolean> {
  try {
    await prisma.$transaction(work);
    return true;
  } catch (err) {
    if (err === changed) return false;
    throw err;
  }
}

/**
 * Pauses a trial that is over (CAL-076). False if it was paid for or extended since
 * the list was read. The subscription goes first, as in billing-service's sync.
 */
const pauseTrial = (organizationId: string, now: Date): Promise<boolean> =>
  unlessChanged(async (tx) => {
    // Waits for a payment that is being saved, then no longer matches. Changes nothing itself.
    const { count } = await tx.subscription.updateMany({
      where: { organizationId, trialEndsAt: { lt: now }, ...NEVER_PAID },
      data: { updatedAt: now },
    });
    if (!count) throw changed;
    const org = await tx.organization.updateMany({
      where: { id: organizationId, status: "TRIAL", gdprDeletedAt: null },
      data: { status: "PAST_DUE" },
    });
    if (!org.count) throw changed;
    await tx.auditLog.create({
      data: {
        actorType: "SYSTEM",
        actorId: "trialExpiryWorker",
        organizationId,
        action: "ORG_STATUS_PAST_DUE",
        target: organizationId,
        metadata: { reason: "trial_expired" },
      },
    });
  });

/**
 * Cancels an organisation that is still overdue. False if a payment, or anything else,
 * changed it since the list was read (CAL-125). The subscription goes first, as in
 * billing-service's sync: the other order could deadlock with a payment.
 */
const cancelOverdue = (organizationId: string, cutoff: Date): Promise<boolean> =>
  unlessChanged(async (tx) => {
    await tx.subscription.updateMany({ where: { organizationId }, data: { status: "CANCELED" } });
    const { count } = await tx.organization.updateMany({
      where: { id: organizationId, status: "PAST_DUE", updatedAt: { lt: cutoff }, gdprDeletedAt: null },
      data: { status: "CANCELED" },
    });
    // Takes back the subscription's change too.
    if (!count) throw changed;
  });

const EXPIRED_INVITATION_DAYS = 30;

export async function trialExpiryWorker(_job: Job) {
  const now = new Date();
  const windowEnd = new Date(now.getTime() + 8 * 24 * 60 * 60 * 1000);

  // Only confirmed addresses: the name in the email may be a stranger's text (CAL-145).
  const subs = await prisma.subscription.findMany({
    where: {
      // Our own trials that are running: not one at Stripe, nor a suspended one.
      ...NEVER_PAID,
      trialEndsAt: { gte: now, lte: windowEnd },
      // Organisations being deleted get no email or status change (CAL-070).
      organization: { status: "TRIAL", gdprDeletedAt: null },
    },
    include: {
      organization: { include: { users: { where: { role: "ADMIN", emailVerified: true } } } },
    },
  });

  let sent = 0;
  for (const sub of subs) {
    if (!sub.trialEndsAt) continue;
    const daysLeft = Math.ceil(
      (sub.trialEndsAt.getTime() - Date.now()) / 86400000
    );
    if (daysLeft !== 7 && daysLeft !== 1) continue;

    const admin = sub.organization.users[0];
    if (!admin?.email) continue;

    const upgradeUrl = `${APP_URL}/billing`;

    try {
      const resp = await fetch(`${NOTIFICATION_SERVICE_URL}/internal/send-email`, {
        method: "POST",
        headers: internalHeaders(),
        body: JSON.stringify({
          template: "trialExpiry",
          to: admin.email,
          data: {
            name: admin.name ?? "",
            daysLeft,
            upgradeUrl,
          },
        }),
      });
      if (!resp.ok) {
        console.error(
          `[trial-expiry] notification-service returned HTTP ${resp.status} for org ${sub.organizationId}`
        );
        continue;
      }
      sent++;
    } catch (err) {
      console.error(`[trial-expiry] email send failed for org ${sub.organizationId}:`, (err as Error)?.name);
    }
  }

  // ---- trials that are over: paused, never closed for it (CAL-076) ----
  const expired = await prisma.subscription.findMany({
    where: {
      status: { notIn: ["ACTIVE"] },
      trialEndsAt: { lt: now },
      organization: { status: "TRIAL", gdprDeletedAt: null },
    },
    include: { organization: true },
  });

  let pastDued = 0;
  for (const sub of expired) {
    if (neverPaid(sub)) {
      try {
        // Stripe's news of a payment can be late or lost. Without an answer nobody is paused.
        if ((await askBilling("trial/payment", sub.organizationId)) !== "unpaid") continue;
        if (await pauseTrial(sub.organizationId, now)) pastDued++;
      } catch (err) {
        // The others go on, and tomorrow's list has this one again.
        reportError("job", "campaign-service", err);
      }
      continue;
    }
    // A trial at Stripe, which Stripe ends itself.
    if (sub.status === "TRIALING") continue;
    // A former customer whom an operator gave a trial.
    // They may have paid since the list was read (CAL-125).
    const { count } = await prisma.organization.updateMany({
      where: { id: sub.organizationId, status: "TRIAL", gdprDeletedAt: null },
      data: { status: "PAST_DUE" },
    });
    if (!count) continue;
    await audit(sub.organizationId, "ORG_STATUS_PAST_DUE", {
      reason: "trial_expired",
      trialEndsAt: sub.trialEndsAt,
    });
    pastDued++;
  }

  // ---- paused trials that may have paid since ----
  const mayHavePaid = await prisma.organization.findMany({
    where: {
      status: "PAST_DUE",
      gdprDeletedAt: null,
      subscription: { is: NEVER_PAID },
      OR: [
        { subscription: { is: { stripeCustomerId: { not: null } } } },
        { provisioning: { is: { stripeCustomerId: { not: null } } } },
      ],
    },
    select: { id: true },
  });
  for (const org of mayHavePaid) {
    try {
      // It opens the account if there is a payment.
      await askBilling("trial/payment", org.id);
    } catch (err) {
      reportError("job", "campaign-service", err);
    }
  }

  // ---- PAST_DUE > 14 days -> CANCELED ----
  const cutoff = new Date(now.getTime() - PAST_DUE_GRACE_DAYS * 86400000);
  const stalePastDue = await prisma.organization.findMany({
    where: { status: "PAST_DUE", updatedAt: { lt: cutoff }, gdprDeletedAt: null, NOT: { subscription: { is: NEVER_PAID } } },
    select: { id: true },
  });

  let canceled = 0;
  for (const org of stalePastDue) {
    try {
      // First at Stripe: nobody may be closed here and still be charged there.
      if (!(await cancelledAtStripe(org.id))) continue;
      if (!(await cancelOverdue(org.id, cutoff))) continue;
    } catch (err) {
      // The others go on. This one is still overdue, so tomorrow's list has it again.
      reportError("job", "campaign-service", err);
      continue;
    }
    await audit(org.id, "ORG_STATUS_CANCELED", {
      reason: "past_due_grace_expired",
      graceDays: PAST_DUE_GRACE_DAYS,
    });
    canceled++;
  }

  // ---- invitations nobody accepted: don't keep the address of someone who never joined (CAL-259) ----
  try {
    await prisma.teamInvitation.deleteMany({
      where: { expiresAt: { lt: new Date(now.getTime() - EXPIRED_INVITATION_DAYS * 86400000) } },
    });
  } catch (err) {
    reportError("job", "campaign-service", err);
  }

  console.log(
    `[trial-expiry] sent=${sent} pastDued=${pastDued} canceled=${canceled}`
  );
  return { sent, pastDued, canceled };
}
