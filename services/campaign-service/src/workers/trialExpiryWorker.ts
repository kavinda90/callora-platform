import { Job } from "bullmq";
import { prisma, internalHeaders, describeVendorError, reportError } from "@callora/shared";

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
async function cancelledAtStripe(organizationId: string): Promise<boolean> {
  const res = await fetch(`${BILLING_SERVICE_URL}/internal/overdue/cancel-subscription`, {
    method: "POST",
    headers: internalHeaders(),
    body: JSON.stringify({ orgId: organizationId }),
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  if (res.status !== 200) throw new Error(`billing-service answered ${res.status}`);
  const { result } = (await res.json()) as { result?: unknown };
  return result === "cancelled";
}

/**
 * Cancels an organisation that is still overdue. False if a payment, or anything else,
 * changed it since the list was read (CAL-125). The subscription goes first, as in
 * billing-service's sync: the other order could deadlock with a payment.
 */
async function cancelOverdue(organizationId: string, cutoff: Date): Promise<boolean> {
  const changed = new Error("changed meanwhile");
  try {
    await prisma.$transaction(async (tx: Pick<typeof prisma, "organization" | "subscription">) => {
      await tx.subscription.updateMany({ where: { organizationId }, data: { status: "CANCELED" } });
      const { count } = await tx.organization.updateMany({
        where: { id: organizationId, status: "PAST_DUE", updatedAt: { lt: cutoff }, gdprDeletedAt: null },
        data: { status: "CANCELED" },
      });
      // Takes back the subscription's change too.
      if (!count) throw changed;
    });
    return true;
  } catch (err) {
    if (err === changed) return false;
    throw err;
  }
}

export async function trialExpiryWorker(_job: Job) {
  const now = new Date();
  const windowEnd = new Date(now.getTime() + 8 * 24 * 60 * 60 * 1000);

  // Only confirmed addresses: the name in the email may be a stranger's text (CAL-145).
  const subs = await prisma.subscription.findMany({
    where: {
      status: "TRIALING",
      trialEndsAt: { gte: now, lte: windowEnd },
      // Organisations being deleted get no email or status change (CAL-070).
      organization: { gdprDeletedAt: null },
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

  // ---- transition expired trials to PAST_DUE ----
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
    if (sub.status === "ACTIVE" || sub.status === "TRIALING") continue;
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

  // ---- PAST_DUE > 14 days -> CANCELED ----
  const cutoff = new Date(now.getTime() - PAST_DUE_GRACE_DAYS * 86400000);
  const stalePastDue = await prisma.organization.findMany({
    where: { status: "PAST_DUE", updatedAt: { lt: cutoff }, gdprDeletedAt: null },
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

  console.log(
    `[trial-expiry] sent=${sent} pastDued=${pastDued} canceled=${canceled}`
  );
  return { sent, pastDued, canceled };
}
