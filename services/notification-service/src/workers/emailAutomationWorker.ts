/**
 * Email Automation worker (CAL-157, CAL-169).
 *
 * The run says what is due: `currentStep` and `context._next`. The timer
 * (emailSweep.ts) queues due runs, so a job only says "look now". Nothing is
 * queued from here.
 *
 *   1. Take the run: `_next.at` moves ahead (2, 4, 8, 16, 32, then 60 minutes)
 *      and `tries` goes up. Of two copies, one takes it.
 *   2. WAIT sets the next step and its date; BRANCH sets the step (forwards
 *      only); SEND_EMAIL claims and sends (lib/email.ts). Success resets `tries`.
 *
 * A killed or failed try is taken again when `_next.at` has passed. After 12 in a
 * row the run is FAILED, with one report. Every change of a run is a
 * compare-and-set on status, step and `_next.at`.
 */
import type { Job } from "bullmq";
import { prisma, logger, isOrgBlocked, reportError, stopping } from "@callora/shared";
import { sendTenantEmail, sendCheck, SpendCapWaitError, type RunChange } from "../lib/email.js";
import { automationStepKey, findEmailAttempt, type Tx } from "../lib/emailClaim.js";
import { nextStepOf, plainAddress, publicContext, type NextStep } from "../lib/automationContext.js";
import {
  renderMergeTags,
  renderSubject,
  buildMergeContext,
  cutText,
  TooLargeError,
  MAX_EMAIL,
  MAX_SUBJECT,
} from "../lib/mergeTags.js";
import { pauseAutomationRuns } from "../lib/pauseBlockedOrgs.js";
import { describeVendorError } from "../lib/vendorError.js";
import { EMAIL_AUTOMATIONS_ENABLED } from "../lib/marketingSwitches.js";

const MAX_TRIES = 12;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** How long a run is left alone after the try that follows `tries` failed ones. */
const backOffMs = (tries: number) => Math.min(60, 2 ** (tries + 1)) * MINUTE;

type Step =
  | { kind: "WAIT"; days: number }
  | { kind: "SEND_EMAIL"; templateId: string; subjectOverride?: string }
  | { kind: "BRANCH"; condition: { field: string; op: string; value: string }; ifTrue: number; ifFalse: number };

/** A run as we last saw it: what a change must still find. */
interface Seen {
  id: string;
  organizationId: string;
  step: number;
  at: number;
  context: Record<string, unknown>;
}

interface Change {
  status?: "COMPLETED" | "FAILED" | "UNKNOWN" | "CANCELED";
  step?: number;
  next?: NextStep;
}

/** Compare-and-set. False if the run isn't RUNNING at that step and time any more. */
async function changeRun(db: Tx, seen: Seen, change: Change): Promise<boolean> {
  const { count } = await db.emailAutomationRun.updateMany({
    where: {
      id: seen.id,
      organizationId: seen.organizationId,
      status: "RUNNING",
      currentStep: seen.step,
      context: { path: ["_next", "at"], equals: seen.at },
    },
    data: {
      status: change.status,
      currentStep: change.step,
      context: change.next && ({ ...seen.context, _next: change.next } as never),
    },
  });
  return count === 1;
}

/** One report for each run: only the change that fails it sends one. */
async function fail(seen: Seen, why: string): Promise<void> {
  if (!(await changeRun(prisma, seen, { status: "FAILED" }))) return;
  logger.error({ runId: seen.id }, `[email-automation] run failed: ${why}`);
  reportError("job", "notification-service", new Error(`automation run ${seen.id} failed: ${why}`));
}

/** True if the step's email has gone out, or may have (D-012). */
async function mayHaveSent(organizationId: string, runId: string, step: number): Promise<boolean> {
  const state = (await findEmailAttempt(organizationId, automationStepKey(runId, step)))?.state;
  return state === "CLAIMED" || state === "UNKNOWN" || state === "ACCEPTED";
}

export async function emailAutomationTick(job: Job<{ runId: string }>): Promise<void> {
  if (!EMAIL_AUTOMATIONS_ENABLED || stopping.aborted) return;
  // A failed lookup up to the take counts no try; the timer queues the run again.
  const run = await prisma.emailAutomationRun.findUnique({
    where: { id: job.data.runId },
    include: { automation: true },
  });
  if (!run || run.status !== "RUNNING") return;
  const next = nextStepOf(run.context);
  if (!next || next.at > Date.now()) return;
  const { id, organizationId, currentStep: step } = run;
  if (await isOrgBlocked(organizationId)) {
    await pauseAutomationRuns(organizationId);
    return;
  }

  const context = run.context as Record<string, unknown>;
  const seen: Seen = { id, organizationId, step, at: next.at, context };
  // An email that may have gone out is never only FAILED: the run stays for its next look.
  if (next.tries >= MAX_TRIES && !(await mayHaveSent(organizationId, id, step))) {
    return fail(seen, `${MAX_TRIES} tries`);
  }
  const taken: NextStep = { at: Date.now() + backOffMs(next.tries), tries: next.tries + 1 };
  if (!(await changeRun(prisma, seen, { next: taken }))) return;
  const mine: Seen = { ...seen, at: taken.at };

  try {
    await runStep(mine, run);
  } catch (err) {
    if (err instanceof SpendCapWaitError) {
      // Not a failed try: the email goes out once the cap allows it.
      await changeRun(prisma, mine, { next: { at: err.until, tries: 0 } });
      return;
    }
    // Blocked since the check above: the run stays at this step (CAL-124).
    if ((err as { blocked?: boolean })?.blocked || (await isOrgBlocked(organizationId).catch(() => false))) {
      await pauseAutomationRuns(organizationId);
      return;
    }
    logger.warn({ runId: id, err: describeVendorError(err) }, "[email-automation] try failed");
    if (taken.tries >= MAX_TRIES && !(await mayHaveSent(organizationId, id, step))) {
      await fail(mine, `${MAX_TRIES} tries`);
    }
  }
}

async function runStep(
  seen: Seen,
  run: {
    automationId: string;
    contactId: string | null;
    automation: { sequence: unknown; active: boolean; deletedAt: Date | null };
  },
): Promise<void> {
  const { id, organizationId, step } = seen;
  const sequence = (Array.isArray(run.automation.sequence) ? run.automation.sequence : []) as Step[];
  const context = publicContext(seen.context);
  const now = () => ({ at: Date.now(), tries: 0 });

  // Switched off or deleted, or the contact is gone: no further email. A deleted
  // contact leaves `contactId` null on the run, but not in its context.
  const contactId = run.contactId ?? (typeof context.contactId === "string" ? context.contactId : null);
  const contact = contactId
    ? await prisma.contact.findFirst({ where: { id: contactId, organizationId } })
    : null;
  if (!run.automation.active || run.automation.deletedAt || (contactId && !contact)) {
    await changeRun(prisma, seen, { status: "CANCELED" });
    return;
  }

  if (step >= sequence.length) {
    await changeRun(prisma, seen, { status: "COMPLETED" });
    return;
  }
  const s = sequence[step];

  if (s.kind === "WAIT") {
    const days = Number(s.days);
    if (!Number.isFinite(days)) return fail(seen, "a WAIT step without a number of days");
    await changeRun(prisma, seen, { step: step + 1, next: { at: Date.now() + Math.max(0, days) * DAY, tries: 0 } });
    return;
  }

  if (s.kind === "BRANCH") {
    const forward = (v: number) => Number.isInteger(v) && v > step && v < sequence.length;
    // Saved before the validator refused it: it could send without end.
    if (!forward(s.ifTrue) || !forward(s.ifFalse)) return fail(seen, "a branch that doesn't point forward");
    const value = String(context[s.condition.field] ?? "");
    const matched = s.condition.op === "=" && value === s.condition.value;
    await changeRun(prisma, seen, { step: matched ? s.ifTrue : s.ifFalse, next: now() });
    return;
  }

  if (s.kind !== "SEND_EMAIL") return fail(seen, "an unknown kind of step");

  /** After the email: the run is read again, so that what was sent is settled. */
  const move = async (tx: Tx, change: RunChange): Promise<boolean> => {
    const current = await tx.emailAutomationRun.findFirst({
      where: { id, organizationId, status: "RUNNING", currentStep: step },
      select: { context: true },
    });
    const next = nextStepOf(current?.context);
    if (!next) return false;
    const found: Seen = { ...seen, at: next.at, context: current.context as Record<string, unknown> };
    if (change !== "next") return changeRun(tx, found, { status: change });
    return changeRun(tx, found, {
      step: step + 1,
      status: step + 1 >= sequence.length ? "COMPLETED" : undefined,
      next: now(),
    });
  };

  const recipient = plainAddress(context.email);
  if (!recipient) {
    logger.warn({ runId: id }, "[email-automation] no usable recipient email in context");
    await prisma.$transaction((tx: Tx) => move(tx, "next"));
    return;
  }
  const template = await sendCheck(
    prisma.emailTemplate.findFirst({
      where: { id: s.templateId, organizationId, deletedAt: null },
    }),
  );
  let content: { subject: string; html: string } | null = null;
  if (!template) {
    logger.warn({ runId: id, templateId: s.templateId }, "[email-automation] missing template");
  } else {
    const merge = buildMergeContext({ email: recipient, contact, extra: context });
    try {
      content = {
        // Cut: drafts from before the limit can be longer.
        subject: renderSubject(cutText(s.subjectOverride || template.subject, MAX_SUBJECT), merge, MAX_EMAIL),
        html: renderMergeTags(template.htmlBody, merge, { max: MAX_EMAIL }),
      };
    } catch (err) {
      if (!(err instanceof TooLargeError)) throw err;
      logger.warn({ runId: id, templateId: s.templateId }, "[email-automation] email too large");
      // No other try: it would be as large. No report: every run of it would send one.
      // An email that may have gone out is settled below, as without content.
      if (!(await mayHaveSent(organizationId, id, step))) {
        await changeRun(prisma, seen, { status: "FAILED" });
        return;
      }
    }
  }
  await sendTenantEmail({
    organizationId,
    runId: id,
    step,
    template: `automation:${run.automationId}`,
    to: recipient,
    contactId: run.contactId,
    content,
    move,
  });
}
