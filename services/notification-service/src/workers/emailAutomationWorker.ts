/**
 * Email Automation worker.
 *
 *   tick job → execute the run's current step:
 *     WAIT       → reschedule self with delay = days*24h, advance step
 *     SEND_EMAIL → send via local sendTenantEmail (org-scoped meter), advance
 *     BRANCH     → evaluate condition against run.context, jump
 *
 * Per-recipient sends use sendTenantEmail() which already handles
 * suppression + quota metering. When a lookup before the send fails, the same
 * job is delayed, so the run stays at its step however long that lasts.
 */
import { DelayedError, type Job } from "bullmq";
import { prisma, logger, isOrgBlocked } from "@callora/shared";
import { sendTenantEmail, sendCheck, SendCheckError } from "../lib/email.js";
import { emailAutomationQueue } from "../lib/queue.js";
import { renderMergeTags, buildMergeContext } from "../lib/mergeTags.js";
import { pauseAutomationRuns } from "../lib/pauseBlockedOrgs.js";
import { describeVendorError } from "../lib/vendorError.js";
import { EMAIL_AUTOMATIONS_ENABLED } from "../lib/marketingSwitches.js";

interface TickJobData {
  runId: string;
  /** The step whose email this job already handed over. */
  sentStep?: number;
}

const RETRY_DELAY_MS = 60_000;

/** Puts this same job back, without using up an attempt. */
async function tryLater(job: Job<TickJobData>, token?: string): Promise<never> {
  await job.moveToDelayed(Date.now() + RETRY_DELAY_MS, token);
  throw new DelayedError();
}

/** The run, or nothing when there is nothing to do for it. */
async function runToTick(runId: string) {
  const run = await prisma.emailAutomationRun.findUnique({
    where: { id: runId },
    include: { automation: true },
  });
  if (!run) return null;
  if (run.status !== "RUNNING") return null;
  if (await isOrgBlocked(run.organizationId)) {
    await pauseAutomationRuns(run.organizationId);
    return null;
  }
  return run;
}

export async function emailAutomationTick(job: Job<TickJobData>, token?: string): Promise<void> {
  if (!EMAIL_AUTOMATIONS_ENABLED) return;
  // Outside the try below: a failed lookup leaves the run RUNNING for the retry,
  // not FAILED (CAL-124). After the last attempt nothing would run it again.
  let run: Awaited<ReturnType<typeof runToTick>>;
  try {
    run = await runToTick(job.data.runId);
  } catch (err) {
    if ((job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? Infinity)) {
      return tryLater(job, token);
    }
    throw err;
  }
  if (!run) return;

  const seq = (run.automation.sequence as any[]) ?? [];
  let step = run.currentStep;
  if (step >= seq.length) {
    await prisma.emailAutomationRun.update({
      where: { id: run.id },
      data: { status: "COMPLETED" },
    });
    return;
  }

  const s = seq[step] as any;
  const ctx = (run.context ?? {}) as Record<string, unknown>;

  try {
    if (s.kind === "WAIT") {
      const next = step + 1;
      await prisma.emailAutomationRun.update({
        where: { id: run.id },
        data: { currentStep: next },
      });
      const delay = Math.max(0, Number(s.days) * 24 * 60 * 60 * 1000);
      await emailAutomationQueue.add(
        "tick",
        { runId: run.id },
        { jobId: `tick:${run.id}:${next}`, delay }
      );
      return;
    }

    if (s.kind === "SEND_EMAIL") {
      if (job.data.sentStep !== step) {
        const tpl = await sendCheck(
          prisma.emailTemplate.findFirst({
            where: {
              id: s.templateId,
              organizationId: run.organizationId,
              deletedAt: null,
            },
          })
        );
        const recipient = (ctx as any).email as string | undefined;
        if (!tpl) {
          logger.warn(
            { runId: run.id, templateId: s.templateId },
            "[email-automation] missing template"
          );
        } else if (!recipient) {
          logger.warn(
            { runId: run.id },
            "[email-automation] no recipient email in context"
          );
        } else {
          const contact = run.contactId
            ? await sendCheck(
                prisma.contact.findFirst({
                  where: { id: run.contactId, organizationId: run.organizationId },
                })
              )
            : null;
          const merge = buildMergeContext({ email: recipient, contact, extra: ctx });
          const subject = s.subjectOverride
            ? renderMergeTags(s.subjectOverride, merge)
            : renderMergeTags(tpl.subject, merge);
          const html = renderMergeTags(tpl.htmlBody, merge);
          await sendTenantEmail(recipient, subject, html, {
            organizationId: run.organizationId,
            template: `automation:${run.automationId}`,
          });
          // Kept on the job, not in the database: if a write below fails, the
          // retry must not send again.
          await job.updateData?.({ ...job.data, sentStep: step }).catch(() => {});
        }
      }
      const next = step + 1;
      if (next >= seq.length) {
        await prisma.emailAutomationRun.update({
          where: { id: run.id },
          data: { currentStep: next, status: "COMPLETED" },
        });
      } else {
        await prisma.emailAutomationRun.update({
          where: { id: run.id },
          data: { currentStep: next },
        });
        await emailAutomationQueue.add(
          "tick",
          { runId: run.id },
          { jobId: `tick:${run.id}:${next}` }
        );
      }
      return;
    }

    if (s.kind === "BRANCH") {
      const fieldVal = String((ctx as any)[s.condition.field] ?? "");
      const matched =
        s.condition.op === "=" ? fieldVal === s.condition.value : false;
      const next = matched ? s.ifTrue : s.ifFalse;
      await prisma.emailAutomationRun.update({
        where: { id: run.id },
        data: { currentStep: next },
      });
      await emailAutomationQueue.add(
        "tick",
        { runId: run.id },
        { jobId: `tick:${run.id}:${next}:${Date.now()}` }
      );
      return;
    }

    await prisma.emailAutomationRun.update({
      where: { id: run.id },
      data: { status: "FAILED" },
    });
  } catch (err: any) {
    // Blocked since the check above: the run stays at this step (CAL-124).
    if (err?.blocked) {
      await pauseAutomationRuns(run.organizationId);
      return;
    }
    if (err instanceof SendCheckError) {
      logger.warn({ runId: run.id }, "[email-automation] a check failed; trying later");
      return tryLater(job, token);
    }
    logger.error({ err: describeVendorError(err), runId: run.id }, "[email-automation] tick failed");
    await prisma.emailAutomationRun
      .update({ where: { id: run.id }, data: { status: "FAILED" } })
      .catch(() => {});
    throw err;
  }
}
