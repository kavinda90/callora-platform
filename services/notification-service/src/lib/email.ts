import nodemailer, { type Transporter } from "nodemailer";
import { prisma, giveUp, stopping, describeVendorError } from "@callora/shared";
import { marketingFooter, unsubscribeFor } from "./unsubscribe.js";
import { assertColdEmailSpendCap, releaseColdEmailSpend } from "./coldEmailBilling.js";
import {
  automationStepKey,
  claimEmails,
  findEmailAttempt,
  outcomeOf,
  settleEmail,
  StepGoneError,
  type AttemptState,
  type Outcome,
  type Tx,
} from "./emailClaim.js";

const FROM =
  process.env.EMAIL_FROM ??
  process.env.SMTP_FROM ??
  "Callora <noreply@callora.ai>";
const APP_URL = process.env.APP_URL ?? "http://localhost:3000";

export const LOGO_DARK = "https://ik.imagekit.io/z85ct1wzn/callora-logo-dark.png";
export const LOGO_LIGHT = "https://ik.imagekit.io/z85ct1wzn/callora-logo-light.png";
export const LOGO_ICON = "https://ik.imagekit.io/z85ct1wzn/callora-logo-icon.png";

export { FROM, APP_URL };

let _transporter: Transporter | null = null;
function getTransporter(): Transporter | null {
  if (_transporter) return _transporter;
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT ?? 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host) return null;
  _transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: user && pass ? { user, pass } : undefined,
    // Nodemailer waits up to ten minutes by default (CAL-158).
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 15_000,
  });
  return _transporter;
}

/** Below the 15 seconds the web app waits, so that it gets an answer. */
const SEND_LIMIT_MS = 12_000;

/** Nodemailer limits each wait, not all of them together (CAL-163). What it does later is unknown. */
async function withinLimit<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("send limit"), { code: "ETIMEDOUT" })), SEND_LIMIT_MS);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** What to say when `outcomeOf` the error is unknown. */
export const MAYBE_SENT = "The email may have been sent. Check before you send it again.";

/** False when nothing was sent because SMTP isn't configured. Throws if it failed: ask `outcomeOf` how. */
export async function sendEmail(args: {
  to: string;
  subject: string;
  html: string;
  headers?: Record<string, string>;
}): Promise<boolean> {
  const { to, subject, html, headers } = args;
  try {
    const transporter = getTransporter();
    if (!transporter) {
      console.warn("[email] Skipped — SMTP_HOST is not set");
      return false;
    }
    const info = await withinLimit(transporter.sendMail({ from: FROM, to, subject, html, ...(headers && { headers }) }));
    console.log(`[email] Sent id=${info.messageId}`);
    return true;
  } catch (err) {
    // The error's text can hold the recipient's address.
    console.error("[email] Send failed:", describeVendorError(err));
    throw err;
  }
}

/**
 * Tenant-scoped suppression check used by email-marketing/automation workers.
 */
export async function isSuppressed(
  email: string,
  orgId: string | null
): Promise<{ suppressed: boolean; reason?: string }> {
  const lowered = email.toLowerCase();
  const row = await prisma.emailSuppression.findFirst({
    where: {
      email: lowered,
      OR: [{ organizationId: orgId ?? undefined }, { organizationId: null }],
    },
    orderBy: { createdAt: "desc" },
  });
  if (!row) return { suppressed: false };
  return { suppressed: true, reason: row.reason };
}

/** A check before a send couldn't be run. Nothing was sent; try again later. */
export class SendCheckError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "SendCheckError";
  }
}

export async function sendCheck<T extends PromiseLike<unknown>>(check: T): Promise<Awaited<T>> {
  try {
    return await check;
  } catch (err) {
    throw new SendCheckError(err);
  }
}

/** The day's spend cap is used up (CAL-128). Nothing was sent; it starts again at `until`. */
export class SpendCapWaitError extends Error {
  readonly until: number;
  /** Of the day in which billing was asked: it can answer after midnight. */
  constructor(askedAt: Date) {
    super("daily spend cap");
    this.until = new Date(askedAt).setUTCHours(24, 0, 0, 0);
    this.name = "SpendCapWaitError";
  }
}

/** What happens to a run once its email step is settled. */
export type RunChange = "next" | "UNKNOWN" | "FAILED";

export interface TenantEmail {
  organizationId: string;
  runId: string;
  step: number;
  /** For `EmailLog.template`. */
  template: string;
  to: string;
  /** The run's, as read: it changes when the contact is deleted. */
  contactId: string | null;
  /** Null when there is nothing to send any more. */
  content: { subject: string; html: string } | null;
  /** Changes the run, only if it is still RUNNING at this step. False if not. */
  move(tx: Tx, change: RunChange): Promise<boolean>;
}

/** Nodemailer takes no abort signal. A send cut short by a shutdown is unknown. */
async function unlessGivenUp<T>(work: () => Promise<T>): Promise<T> {
  let abort: () => void = () => undefined;
  const cut = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error("shutting down"));
    giveUp.addEventListener("abort", abort, { once: true });
  });
  try {
    if (giveUp.aborted) abort();
    return await Promise.race(giveUp.aborted ? [cut] : [cut, work()]);
  } finally {
    giveUp.removeEventListener("abort", abort);
  }
}

/**
 * The email of one automation step, claimed before it is sent (CAL-169), so that
 * it goes out once at most. Whatever is settled here is written together with the
 * `EmailLog` row and the run's change:
 *  - sent, opted out, over the email quota or the monthly spend cap: the run goes
 *    on (all but the first are only logged);
 *  - refused for good: the run is FAILED;
 *  - maybe sent, now or before: the run is UNKNOWN.
 *
 * Throws `SendCheckError` when the email certainly didn't go out and can be tried
 * again, `SpendCapWaitError` when the day's spend cap is used up, and
 * `QuotaExceededError` with `blocked` for a blocked organisation.
 * Returns without a change when someone else has the step or during a shutdown.
 */
export async function sendTenantEmail(email: TenantEmail): Promise<void> {
  const { organizationId, runId, step, to, contactId, content, move } = email;
  const stepKey = automationStepKey(runId, step);

  const log = (tx: Tx, status: string, error: string | null, providerMessageId: string | null = null) =>
    tx.emailLog.create({
      data: {
        organizationId,
        recipient: to,
        subject: content?.subject ?? "",
        template: email.template,
        status,
        providerMessageId,
        error,
      },
    });
  /** Not sent for a reason that is settled: logged, and the run goes on. */
  const skip = (status: string, error: string) =>
    prisma.$transaction(async (tx: Tx) => {
      if (await move(tx, "next")) await log(tx, status, error);
    });
  /** The run may have become UNKNOWN, with its row, in another job. */
  const unknown = async (tx: Tx) => {
    const moved = await move(tx, "UNKNOWN");
    const logged =
      !moved &&
      (await tx.emailAutomationRun.findFirst({ where: { id: runId, organizationId }, select: { status: true } }))
        ?.status === "UNKNOWN";
    if (!logged) await log(tx, "UNKNOWN", "result_unknown");
  };
  const claimedBefore = async (state: AttemptState): Promise<void> => {
    // CLAIMED: looked at again later; by then the claim is settled or expired.
    if (state === "ACCEPTED") await prisma.$transaction((tx: Tx) => move(tx, "next"));
    if (state === "UNKNOWN") await prisma.$transaction(unknown);
  };

  const attempt = await sendCheck(findEmailAttempt(organizationId, stepKey));
  if (attempt && attempt.state !== "RELEASED") return claimedBefore(attempt.state);
  if (!content) {
    await prisma.$transaction((tx: Tx) => move(tx, "next"));
    return;
  }

  const unsubscribe = unsubscribeFor({ recipient: to, orgId: organizationId });
  const mail = { subject: content.subject, html: content.html + marketingFooter(unsubscribe), headers: unsubscribe.headers };

  // Before the claim: a mail server that is down must not make people unknown.
  const transporter = getTransporter();
  if (!transporter) throw new SendCheckError("SMTP_HOST is not set");
  await sendCheck(transporter.verify());
  if (stopping.aborted) return;

  // Before the claim too. Given back unless the email went out, or may have.
  const askedAt = new Date();
  const cap = await sendCheck(assertColdEmailSpendCap(organizationId));
  if (!cap.ok) {
    // As over the email quota, which is monthly too.
    if (cap.scope === "monthly") return skip("SPEND_CAP", "spend_cap:monthly");
    throw new SpendCapWaitError(askedAt);
  }
  let unspent = true;
  try {
    let claim: Awaited<ReturnType<typeof claimEmails>>;
    try {
      claim = await claimEmails(organizationId, [{ stepKey, to, recipientId: runId }], async (tx: Tx) => {
        // Looked at once more: switched off or deleted since (D-020).
        const there = await tx.emailAutomationRun.findFirst({
          where: {
            id: runId,
            organizationId,
            status: "RUNNING",
            currentStep: step,
            contactId,
            automation: { active: true, deletedAt: null },
          },
          select: { id: true },
        });
        if (!there) throw new StepGoneError();
      });
    } catch (err) {
      if (err instanceof StepGoneError) return;
      const refusal = err as { name?: string; blocked?: boolean; message: string };
      if (refusal?.name !== "QuotaExceededError") throw new SendCheckError(err);
      if (refusal.blocked) throw err;
      await skip("QUOTA_EXCEEDED", refusal.message);
      return;
    }
    if (claim.suppressed.length) {
      await skip("SUPPRESSED", `suppressed:${claim.suppressed[0].reason}`);
      return;
    }
    if (claim.taken.length) return claimedBefore(claim.taken[0].state);

    let outcome: Outcome;
    let failure: unknown;
    unspent = false;
    try {
      // As an object, nodemailer doesn't parse the address: one recipient.
      const info = await unlessGivenUp(() =>
        transporter.sendMail({ from: FROM, to: { name: "", address: to }, ...mail }),
      );
      outcome = { kind: "sent", vendorId: info.messageId ?? "" };
    } catch (err) {
      failure = err;
      outcome = outcomeOf(err);
    }
    unspent = outcome.kind === "refused";

    await settleEmail(claim.won[0].attemptId, outcome, async (tx) => {
      if (outcome.kind === "sent") {
        await move(tx, "next");
        await log(tx, "SENT", null, outcome.vendorId || null);
      } else if (outcome.kind === "unknown") {
        await unknown(tx);
      } else if (!outcome.retry) {
        await move(tx, "FAILED");
        // The code only: the server's text can quote the address.
        const { smtp } = describeVendorError(failure);
        await log(tx, "FAILED", smtp ? `smtp_${smtp}` : "send_failed");
      }
    });

    if (outcome.kind !== "sent") {
      console.warn(`[email] Automation run ${runId} not confirmed as sent:`, describeVendorError(failure));
    }
    if (outcome.kind === "refused" && outcome.retry) throw new SendCheckError("refused for now");
  } finally {
    if (unspent) await releaseColdEmailSpend(organizationId, cap);
  }
}
