/**
 * Cold-sequence tick worker.
 *
 * Repeatable BullMQ job (every 60s — see workers/index.ts) that scans for
 * recipients due to receive their next step, then enqueues per-recipient
 * `cold-send` jobs. The send worker does the actual Resend call.
 *
 * Filtering rules:
 *   - sequence.status = RUNNING (PAUSED stops fan-out)
 *   - recipient.status = ACTIVE
 *   - recipient.nextSendAt <= now()
 *   - now() falls inside sequence.sendingDays + window (in defaultTimezone)
 *   - sequence has a step at recipient.currentStep (if it was deleted: go on to
 *     the next one; if there is none: mark COMPLETED)
 *
 * For window-misses we push nextSendAt forward to the next allowed start
 * — no job is enqueued and we move on. This keeps the tick idempotent.
 */

import type { Job } from "bullmq";
import { prisma, logger } from "@callora/shared";
import { afterDeletedStep } from "../lib/deletedStep.js";
import { coldStepKey } from "../lib/emailClaim.js";
import { coldSendQueue } from "../lib/queue.js";
import { isWithinWindow, nextWindowStart } from "../lib/coldEmailWindow.js";
import { pauseBlockedOrgs, SHADOW_NAME } from "../lib/pauseBlockedOrgs.js";
import { coldSendingEnabled, pauseColdWork } from "../lib/coldSending.js";
import { resendPaused } from "../lib/resendPause.js";

const SCAN_BATCH = 250;

export async function coldSequenceTick(_job: Job): Promise<void> {
  // Before the scan, so nothing is queued for a blocked organisation (CAL-124).
  await pauseBlockedOrgs();

  // Cold email off: pause what is running and queue nothing (CAL-126).
  if (!coldSendingEnabled()) {
    await pauseColdWork();
    return;
  }

  // Everyone stays due and goes on where they were (CAL-188).
  if (resendPaused()) return;

  const now = new Date();

  const due = await prisma.coldRecipient.findMany({
    where: {
      status: "ACTIVE",
      nextSendAt: { lte: now },
      // Not the hidden helper sequences: only the outreach tick sends for those. An
      // out-of-office reply makes their recipient due again (CAL-126).
      sequence: { status: "RUNNING", deletedAt: null, name: { not: SHADOW_NAME } },
    },
    take: SCAN_BATCH,
    orderBy: { nextSendAt: "asc" },
    include: {
      sequence: {
        select: {
          id: true,
          status: true,
          sendingDays: true,
          sendingStartHour: true,
          sendingEndHour: true,
          defaultTimezone: true,
          throttlePerHour: true,
        },
      },
    },
  });

  if (!due.length) return;

  let enqueued = 0;
  let deferred = 0;
  let completed = 0;

  for (const r of due) {
    const seq = r.sequence;

    // Step lookup — required to know where to send next.
    const step = await prisma.coldSequenceStep.findFirst({
      where: { sequenceId: seq.id, order: { gte: r.currentStep } },
      orderBy: { order: "asc" },
    });

    if (!step) {
      // Out of steps → recipient finished.
      await prisma.coldRecipient.update({
        where: { id: r.id },
        data: { status: "COMPLETED", nextSendAt: null },
      });
      completed++;
      continue;
    }

    // Their step was deleted (CAL-147).
    if (step.order !== r.currentStep) {
      const then = await afterDeletedStep(
        r.organizationId, [coldStepKey(r.id, r.currentStep)], r.nextSendAt ?? now, step.waitDays,
      );
      await prisma.coldRecipient.updateMany({
        // The date too: an out-of-office reply may have moved it.
        where: { id: r.id, status: "ACTIVE", currentStep: r.currentStep, nextSendAt: r.nextSendAt },
        data:
          then.next === "hold"
            ? { nextSendAt: null } // as `hold` in coldSendWorker.ts: there is no status for it
            : { nextSendAt: then.at, ...(then.next === "go on" && { currentStep: step.order }) },
      });
      deferred++;
      continue;
    }

    // Window check (recipient timezone unknown for now → use sequence default).
    if (!isWithinWindow(now, seq, null)) {
      const next = nextWindowStart(now, seq, null);
      await prisma.coldRecipient.update({
        where: { id: r.id },
        data: { nextSendAt: next },
      });
      deferred++;
      continue;
    }

    // Idempotent jobId so a re-tick won't double-enqueue.
    const jobId = `cold-send-${r.id}-${r.currentStep}`;

    // Add small jitter (0–60s) to spread bursts.
    const jitter = Math.floor(Math.random() * 60_000);

    await coldSendQueue.add(
      "send",
      {
        recipientId: r.id,
        sequenceId: seq.id,
        organizationId: r.organizationId,
        stepId: step.id,
      },
      { jobId, delay: jitter },
    );
    enqueued++;
  }

  if (enqueued || deferred || completed) {
    logger.info(
      { enqueued, deferred, completed, scanned: due.length },
      "[cold-sequence-tick] cycle done",
    );
  }
}
