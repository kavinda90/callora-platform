/**
 * An operator's change of an organisation's status (CAL-142).
 *
 * While an organisation is suspended, Stripe events update its subscription but
 * not the organisation. So whoever lifts the suspension has to look at the
 * subscription, or a customer who cancelled meanwhile gets the app for free.
 */
import { prisma } from "@callora/shared";
import { writeAuditOrThrow, type AuditParams } from "./audit.js";

export type OrgStatus = "TRIAL" | "ACTIVE" | "PAST_DUE" | "SUSPENDED" | "CANCELED";

export type StatusChange =
  | { ok: true; from: string; to: OrgStatus; subscriptionStatus: string | null }
  | { ok: false; reason: "not_found" | "not_suspended" | "org_closed" }
  | { ok: false; reason: "trial_ended" }
  | { ok: false; reason: "trial_not_possible" }
  | { ok: false; reason: "subscription_mismatch"; subscriptionStatus: string };

/** The status an organisation gets back, given what is stored about its subscription. */
export function statusAfterSuspension(subscriptionStatus: string | null, before: OrgStatus | null): OrgStatus {
  if (subscriptionStatus === "ACTIVE") return "ACTIVE";
  if (subscriptionStatus === "PAST_DUE") return "PAST_DUE";
  if (subscriptionStatus === "CANCELED") return "CANCELED";
  // No subscription, a trial or an unfinished checkout: as it was.
  return before ?? "TRIAL";
}

interface Options {
  /** Leave out to work it out from the subscription. */
  to?: OrgStatus;
  /** Status before the suspension, if known. */
  before?: OrgStatus | null;
  onlyIfSuspended?: boolean;
  /** The operator has seen that the subscription is overdue or cancelled and opens the app anyway. */
  confirm?: boolean;
  /** With `to: "TRIAL"`: the trial ends this many days from now. It gives time, not more calls or leads (CAL-076). */
  trialDays?: number;
  /** The record of the change, saved together with it. */
  audit: (change: Extract<StatusChange, { ok: true }>) => AuditParams;
}

export async function changeOrgStatus(id: string, options: Options): Promise<StatusChange> {
  return prisma.$transaction(async (tx: Pick<typeof prisma, "organization" | "subscription" | "auditLog" | "$queryRaw">): Promise<StatusChange> => {
    // A Stripe event writes the subscription first, then the organisation unless it is
    // SUSPENDED. Holding the subscription makes that event wait for the whole change.
    // Holding only the organisation doesn't: the event would skip it, and be lost.
    await tx.$queryRaw`SELECT 1 FROM "Subscription" WHERE "organizationId" = ${id} FOR UPDATE`;

    const org = await tx.organization.findUnique({ where: { id }, select: { status: true, gdprDeletedAt: true } });
    if (!org) return { ok: false, reason: "not_found" };
    // Only the deletion changes the status of an organisation being deleted (CAL-070).
    if (org.gdprDeletedAt) return { ok: false, reason: "org_closed" };
    if (options.onlyIfSuspended && org.status !== "SUSPENDED") return { ok: false, reason: "not_suspended" };

    // Locks the row, if nobody changed it since the read.
    const { count } = await tx.organization.updateMany({
      where: { id, gdprDeletedAt: null, status: org.status },
      data: { status: org.status },
    });
    if (count === 0) return { ok: false, reason: options.onlyIfSuspended ? "not_suspended" : "org_closed" };

    const subscription = await tx.subscription.findUnique({
      where: { organizationId: id },
      select: { status: true, trialEndsAt: true },
    });
    const subscriptionStatus = subscription?.status ?? null;
    const to = options.to ?? statusAfterSuspension(subscriptionStatus, options.before ?? null);

    // Someone who had a plan can't choose one while on a trial, and owes a payment after it.
    if (options.to === "TRIAL" && (subscriptionStatus === "CANCELED" || subscriptionStatus === "PAST_DUE")) {
      return { ok: false, reason: "trial_not_possible" };
    }

    const opens = to === "ACTIVE" || to === "TRIAL";
    if (opens && !options.confirm && (subscriptionStatus === "CANCELED" || subscriptionStatus === "PAST_DUE")) {
      return { ok: false, reason: "subscription_mismatch", subscriptionStatus };
    }

    if (options.to === "TRIAL") {
      // The daily job would pause it again at once.
      const over = !!subscription?.trialEndsAt && subscription.trialEndsAt.getTime() <= Date.now();
      if (options.trialDays) {
        const trialEndsAt = new Date(Date.now() + options.trialDays * 24 * 60 * 60_000);
        await tx.subscription.updateMany({ where: { organizationId: id }, data: { trialEndsAt } });
      } else if (over) {
        return { ok: false, reason: "trial_ended" };
      }
    }

    await tx.organization.update({ where: { id }, data: { status: to } });
    const change = { ok: true as const, from: org.status, to, subscriptionStatus };
    await writeAuditOrThrow(tx, options.audit(change));
    return change;
  });
}

/** The HTTP answer for a refused change. */
export function refusal(result: Extract<StatusChange, { ok: false }>): { status: number; body: Record<string, unknown> } {
  switch (result.reason) {
    case "not_found":
      return { status: 404, body: { error: "Organization not found" } };
    case "not_suspended":
      return { status: 409, body: { error: "Organization is not SUSPENDED" } };
    case "org_closed":
      return { status: 409, body: { error: "Organization is being deleted, or changed while saving" } };
    case "trial_ended":
      return { status: 409, body: { error: "trial_ended", message: "The trial is over. Say how many days to add." } };
    case "trial_not_possible":
      return { status: 409, body: { error: "trial_not_possible", message: "This customer had a plan before, so a trial isn't possible. Use ACTIVE to give access." } };
    case "subscription_mismatch":
      return {
        status: 409,
        body: {
          error: "subscription_mismatch",
          subscriptionStatus: result.subscriptionStatus,
          message: `The subscription is ${result.subscriptionStatus}. Send confirm: true to open the app anyway.`,
        },
      };
  }
}
