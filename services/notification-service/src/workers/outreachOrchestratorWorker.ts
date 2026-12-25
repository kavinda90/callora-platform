/**
 * Outreach orchestrator — Wave D.
 *
 * Single-channel cold sequences fire from `coldSequenceTickWorker`. The
 * Outreach orchestrator is the multi-channel cousin: each recipient is in
 * exactly ONE outreach sequence, advancing through a flat list of mixed
 * EMAIL / CALL / WAIT steps.
 *
 * Per tick:
 *   1. Scan OutreachRecipient WHERE status=ACTIVE AND nextActionAt<=now()
 *   2. For each, look up steps[currentStep]. No step → COMPLETED.
 *   3. Dispatch by kind:
 *      - EMAIL : create a one-shot ColdSequence/ColdSend pair (or call
 *                cold-send dispatcher directly) using the step's templates.
 *      - CALL  : POST calling-service /internal/outreach-call (a thin
 *                wrapper that returns synchronously with a CallLog stub
 *                and queues the actual Vapi dial).
 *      - WAIT  : just bump nextActionAt forward.
 *   4. Advance currentStep + nextActionAt to the next step.
 *
 * Cross-channel stop signals:
 *   - cold-reply worker maps the recipient via OutreachRecipient.email and
 *     sets status=REPLIED + nextActionAt=null when stopOnReply is true.
 *   - calling-service callback (POST /internal/outreach-call-result) sets
 *     status=BOOKED when the call disposition is positive and stopOnCallBooked.
 *
 * The orchestrator NEVER advances past the current step during a single
 * tick — at most one step is fired per recipient per tick. Failures inside
 * EMAIL / CALL surface as logged warnings and the recipient is deferred
 * 5 minutes; the failure is not the orchestrator's job to retry.
 */

import type { Job } from "bullmq";
import { prisma, logger } from "@callora/shared";
import { coldSendQueue } from "../lib/queue.js";
import { isWithinWindow, nextWindowStart } from "../lib/coldEmailWindow.js";
import { pauseBlockedOrgs, pauseOutreachSequence } from "../lib/pauseBlockedOrgs.js";
import { coldSendingEnabled, pauseColdWork, COLD_EMAIL_OFF_ACTION } from "../lib/coldSending.js";

const SCAN_BATCH = 250;
const CALLING_SERVICE_URL =
  process.env.CALLING_SERVICE_URL || "http://calling-service:4004";

type SeqRow = {
  id: string;
  status: string;
  sendingDays: number[];
  sendingStartHour: number;
  sendingEndHour: number;
  defaultTimezone: string;
};

async function dispatchCallStep(args: {
  recipientId: string;
  organizationId: string;
  phone: string;
  callPrompt: string | null;
  callMaxDurationSec: number;
  vars: Record<string, unknown>;
}): Promise<{ ok: boolean; callLogId?: string; error?: string }> {
  try {
    const res = await fetch(
      `${CALLING_SERVICE_URL}/internal/outreach-call`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          organizationId: args.organizationId,
          phone: args.phone,
          prompt: args.callPrompt ?? "",
          maxDurationSec: args.callMaxDurationSec,
          vars: args.vars,
          source: { kind: "outreach", recipientId: args.recipientId },
        }),
      },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { ok: false, error: `calling_${res.status}:${body.slice(0, 200)}` };
    }
    const json = (await res.json().catch(() => ({}))) as { callLogId?: string };
    return { ok: true, callLogId: json.callLogId };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function outreachTick(_job: Job): Promise<void> {
  // Before the scan: no dial, email or spend-cap reservation for a blocked
  // organisation, and nothing of theirs left to start by itself (CAL-124).
  await pauseBlockedOrgs();
  // Cold email off: pause every sequence with an email step, so none of its
  // steps runs. Sequences with only calls and waits carry on (CAL-126).
  const emailOff = !coldSendingEnabled();
  if (emailOff) await pauseColdWork();

  const now = new Date();

  const due = await prisma.outreachRecipient.findMany({
    where: {
      status: "ACTIVE",
      nextActionAt: { lte: now },
      sequence: {
        status: "RUNNING",
        deletedAt: null,
        // An email step may have been added since the pause above.
        ...(emailOff ? { steps: { none: { kind: "EMAIL" as const } } } : {}),
      },
    },
    take: SCAN_BATCH,
    orderBy: { nextActionAt: "asc" },
    include: {
      sequence: {
        select: {
          id: true,
          status: true,
          sendingDays: true,
          sendingStartHour: true,
          sendingEndHour: true,
          defaultTimezone: true,
        },
      },
    },
  });

  if (!due.length) return;

  let dispatched = 0;
  let deferred = 0;
  let completed = 0;

  for (const r of due) {
    const seq = r.sequence as SeqRow;
    const step = await prisma.outreachStep.findUnique({
      where: { sequenceId_order: { sequenceId: seq.id, order: r.currentStep } },
    });

    if (!step) {
      await prisma.outreachRecipient.update({
        where: { id: r.id },
        data: { status: "COMPLETED", nextActionAt: null },
      });
      completed++;
      continue;
    }

    // An email step added since the pause above (CAL-126). Before the window
    // check and the "no email address" skip, which would move the recipient on.
    if (step.kind === "EMAIL" && !coldSendingEnabled()) {
      await pauseOutreachSequence(r.organizationId, seq.id, COLD_EMAIL_OFF_ACTION);
      continue;
    }

    // Window check applies to EMAIL only — calls have their own TCPA logic
    // server-side in calling-service. WAIT also bypasses.
    if (step.kind === "EMAIL" && !isWithinWindow(now, seq, null)) {
      const next = nextWindowStart(now, seq, null);
      await prisma.outreachRecipient.update({
        where: { id: r.id },
        data: { nextActionAt: next },
      });
      deferred++;
      continue;
    }

    // Pre-compute next step's nextActionAt for advancement after dispatch.
    const nextStep = await prisma.outreachStep.findFirst({
      where: { sequenceId: seq.id, order: { gt: step.order } },
      orderBy: { order: "asc" },
    });
    const advanceData: {
      currentStep?: number;
      nextActionAt: Date | null;
      status?: "ACTIVE" | "COMPLETED";
    } = nextStep
      ? {
          currentStep: nextStep.order,
          nextActionAt: new Date(
            Date.now() + nextStep.waitDays * 24 * 60 * 60 * 1000,
          ),
        }
      : { nextActionAt: null, status: "COMPLETED" };

    if (step.kind === "WAIT") {
      await prisma.outreachRecipient.update({
        where: { id: r.id },
        data: advanceData,
      });
      dispatched++;
      continue;
    }

    if (step.kind === "EMAIL") {
      if (!r.email) {
        // Recipient has no email — skip the step.
        await prisma.outreachRecipient.update({
          where: { id: r.id },
          data: advanceData,
        });
        dispatched++;
        continue;
      }
      // Materialize a ColdSend via the cold-send worker. Easiest path:
      // create a transient ColdRecipient + ColdSequenceStep is overkill.
      // Instead we enqueue a `send` job carrying the per-step payload that
      // a small handler in coldSendWorker can also serve. For Wave D we
      // reuse the ColdSend infra by upserting a hidden helper sequence per
      // outreach sequence — simplest path is a single-step adhoc ColdSend
      // record skipping the sequence machinery.
      //
      // Pragmatic approach: write a ColdSend row with sequenceId pointing at
      // the OutreachSequence.id and stepId pointing at OutreachStep.id is
      // a schema mismatch (ColdSend FKs ColdSequence). So we POST internally
      // to the existing cold-send queue with ad-hoc data — but the worker
      // currently reads from ColdRecipient. Cleaner: provision shadow rows.
      //
      // To avoid blowing up Wave D scope, the orchestrator delegates by
      // calling a shared helper in cold-send-as-library mode; if the helper
      // isn't present (Wave E), we log + advance.
      try {
        const { dispatchAdhocColdSend } = await import(
          "./coldSendAdhoc.js"
        );
        const result = await dispatchAdhocColdSend({
          organizationId: r.organizationId,
          recipientEmail: r.email,
          vars: (r.vars as Record<string, unknown>) ?? {},
          subjectTemplate: step.subjectTemplate ?? "",
          bodyTemplate: step.bodyTemplate ?? "",
          textBodyTemplate: step.textBodyTemplate ?? null,
          useAiOpener: step.useAiOpener,
          fromNamePersona: undefined, // resolved inside helper from outreach seq
          outreachRecipientId: r.id,
          outreachSequenceId: seq.id,
          isFirstStep: step.order === 0,
        });
        if (result.ok) {
          await prisma.outreachRecipient.update({
            where: { id: r.id },
            data: {
              ...advanceData,
              lastEmailSendId: result.coldSendId ?? null,
            },
          });
          await prisma.outreachSequence.update({
            where: { id: seq.id },
            data: { totalSent: { increment: 1 } },
          });
        } else {
          logger.warn(
            { recipientId: r.id, error: result.error },
            "[outreach] EMAIL step dispatch failed; deferring 5m",
          );
          await prisma.outreachRecipient.update({
            where: { id: r.id },
            data: { nextActionAt: new Date(Date.now() + 5 * 60_000) },
          });
        }
      } catch (err) {
        logger.warn(
          { err: (err as Error).message },
          "[outreach] adhoc cold-send helper unavailable; deferring",
        );
        await prisma.outreachRecipient.update({
          where: { id: r.id },
          data: { nextActionAt: new Date(Date.now() + 30 * 60_000) },
        });
      }
      dispatched++;
      continue;
    }

    if (step.kind === "CALL") {
      if (!r.phone) {
        await prisma.outreachRecipient.update({
          where: { id: r.id },
          data: advanceData,
        });
        dispatched++;
        continue;
      }
      const result = await dispatchCallStep({
        recipientId: r.id,
        organizationId: r.organizationId,
        phone: r.phone,
        callPrompt: step.callPrompt,
        callMaxDurationSec: step.callMaxDurationSec,
        vars: (r.vars as Record<string, unknown>) ?? {},
      });
      if (result.ok) {
        await prisma.outreachRecipient.update({
          where: { id: r.id },
          data: {
            ...advanceData,
            lastCallLogId: result.callLogId ?? null,
          },
        });
      } else {
        logger.warn(
          { recipientId: r.id, error: result.error },
          "[outreach] CALL step dispatch failed; deferring 5m",
        );
        await prisma.outreachRecipient.update({
          where: { id: r.id },
          data: { nextActionAt: new Date(Date.now() + 5 * 60_000) },
        });
      }
      dispatched++;
      continue;
    }
  }

  // Avoid linter warnings about unused queue import in this file (the
  // cold-send queue may be used by future direct enqueue paths).
  void coldSendQueue;

  if (dispatched || deferred || completed) {
    logger.info(
      { dispatched, deferred, completed, scanned: due.length },
      "[outreach-tick] cycle done",
    );
  }
}
