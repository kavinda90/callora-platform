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
 *   2. For each, look up steps[currentStep]. Deleted → the next one. None left → COMPLETED.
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
 *
 * CAL-081: calling-service makes one call per number and step, so asking again
 * is safe. A call that may have been made leaves the recipient UNKNOWN: no
 * later step. Every write applies only if the recipient is still ACTIVE on the
 * step that was read, so a reply or an opt-out during a step stays.
 *
 * CAL-169: email steps are claimed the same way (lib/emailClaim.ts), and an
 * unclear send also leaves the recipient UNKNOWN.
 */

import type { Job } from "bullmq";
import { prisma, logger, stopping, giveUp, internalHeaders, parsePhone } from "@callora/shared";
import { coldSendQueue } from "../lib/queue.js";
import { isWithinWindow, nextWindowStart } from "../lib/coldEmailWindow.js";
import { pauseBlockedOrgs, pauseOutreachSequence, type PauseAction } from "../lib/pauseBlockedOrgs.js";
import { coldSendingEnabled, pauseColdWork, COLD_EMAIL_OFF_ACTION } from "../lib/coldSending.js";
import { hasUnreadReply } from "../lib/unreadReply.js";
import { afterDeletedStep } from "../lib/deletedStep.js";
import { CLAIMED_RECHECK_MS, RETRY_AFTER_MS, outreachStepKey, outreachStepPrefix } from "../lib/emailClaim.js";

const SCAN_BATCH = 250;
const CALLING_SERVICE_URL =
  process.env.CALLING_SERVICE_URL || "http://calling-service:4004";

/** Calls refused for good, one after the other: the cause is then not the person (CAL-307). */
const MAX_REFUSED = 5;
/** How many in a row, by sequence. A restart starts again at none. */
const refusedInARow = new Map<string, number>();

type SeqRow = {
  id: string;
  status: string;
  sendingDays: number[];
  sendingStartHour: number;
  sendingEndHour: number;
  defaultTimezone: string;
};

type CallStepResult =
  | { next: "advance"; callLogId?: string }
  | { next: "unknown" }
  | { next: "stop"; error: string; rejected?: boolean }
  | { next: "pause"; action: PauseAction }
  | { next: "later"; at: Date }
  | { next: "retry"; error: string };

/** A write that loses to anything which changed the recipient meanwhile. */
async function updateRecipient(
  r: { id: string; organizationId: string; currentStep: number },
  data: Parameters<typeof prisma.outreachRecipient.updateMany>[0]["data"],
): Promise<void> {
  await prisma.outreachRecipient.updateMany({
    where: { id: r.id, organizationId: r.organizationId, status: "ACTIVE", currentStep: r.currentStep },
    data,
  });
}

async function dispatchCallStep(args: {
  recipientId: string;
  organizationId: string;
  sequenceId: string;
  step: number;
  phone: string;
  callPrompt: string | null;
  callMaxDurationSec: number;
  vars: Record<string, unknown>;
}): Promise<CallStepResult> {
  // Cut if a shutdown can't wait; a listener per request, so none pile up.
  const cut = new AbortController();
  const abort = () => cut.abort();
  if (giveUp.aborted) abort();
  giveUp.addEventListener("abort", abort, { once: true });
  try {
    const res = await fetch(
      `${CALLING_SERVICE_URL}/internal/outreach-call`,
      {
        method: "POST",
        headers: internalHeaders(),
        signal: cut.signal,
        body: JSON.stringify({
          organizationId: args.organizationId,
          phone: args.phone,
          prompt: args.callPrompt ?? "",
          maxDurationSec: args.callMaxDurationSec,
          vars: args.vars,
          source: {
            kind: "outreach",
            recipientId: args.recipientId,
            sequenceId: args.sequenceId,
            step: args.step,
          },
        }),
      },
    );
    const body = (await res.json().catch(() => null)) as
      | { callLogId?: string; error?: string; state?: string; nextAt?: string; blocked?: boolean }
      | null;
    if (res.ok) return { next: "advance", callLogId: body?.callLogId };
    if (res.status === 409 && body?.state === "ACCEPTED") return { next: "advance" };
    if ((res.status === 409 && body?.state === "UNKNOWN") || res.status === 504) return { next: "unknown" };
    if (res.status === 409 && body?.error === "outside_calling_hours") {
      const at = new Date(body.nextAt ?? "");
      if (at.getTime() > Date.now()) return { next: "later", at };
    }
    if (res.status === 409 && body?.error === "ai_caller_not_set_up") {
      return { next: "pause", action: "WORK_PAUSED_CALLER_NOT_SET_UP" };
    }
    // Refused for good, on a do-not-call list, or a number we may never call:
    // asking again changes nothing (CAL-165).
    if (res.status === 422 || (res.status === 451 && body?.error === "dnc_blocked")) {
      return { next: "stop", error: `calling_${res.status}`, rejected: res.status === 422 };
    }
    // Left running, the calls would start by themselves after an upgrade.
    if (res.status === 429 && body?.error === "trial_call_cap_exceeded") {
      return { next: "pause", action: "WORK_PAUSED_TRIAL_CALL_CAP" };
    }
    // Asking again changes nothing until the customer upgrades or resumes (CAL-284).
    if (res.status === 429 && body?.error === "quota_exceeded") {
      return { next: "pause", action: body.blocked ? "WORK_PAUSED_ORG_BLOCKED" : "WORK_PAUSED_CALL_QUOTA" };
    }
    // Asked again and again, they would hold up other customers' people (CAL-180).
    if (res.status === 429 && body?.error === "spend_cap_exceeded") {
      return { next: "pause", action: "WORK_PAUSED_SPEND_CAP" };
    }
    // Status only: an error's text can quote the phone number.
    return { next: "retry", error: `calling_${res.status}` };
  } catch (err) {
    return { next: "retry", error: (err as Error).name };
  } finally {
    giveUp.removeEventListener("abort", abort);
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
    // A shutdown starts no new step (CAL-081).
    if (stopping.aborted) break;
    const seq = r.sequence as SeqRow;
    // A tick can take long. Since the scan they may have replied, or the
    // sequence may have been paused, here or by the customer.
    const there = await prisma.outreachRecipient.findFirst({
      where: {
        id: r.id,
        organizationId: r.organizationId,
        status: "ACTIVE",
        currentStep: r.currentStep,
        sequence: { status: "RUNNING", deletedAt: null },
      },
      select: { id: true },
    });
    if (!there) continue;
    const step = await prisma.outreachStep.findFirst({
      where: { sequenceId: seq.id, order: { gte: r.currentStep } },
      orderBy: { order: "asc" },
    });

    if (!step) {
      await updateRecipient(r, { status: "COMPLETED", nextActionAt: null });
      completed++;
      continue;
    }

    // Their step was deleted (CAL-147). It may have been a call or an email.
    if (step.order !== r.currentStep) {
      const phone = parsePhone(r.phone ?? "");
      const then = await afterDeletedStep(
        r.organizationId,
        [
          ...("e164" in phone ? [`${outreachStepPrefix(seq.id)}${r.currentStep}:${phone.e164}`] : []),
          ...(r.email ? [outreachStepKey(seq.id, r.currentStep, r.email)] : []),
        ],
        r.nextActionAt ?? now,
        step.waitDays,
      );
      await prisma.outreachRecipient.updateMany({
        // The date too: an out-of-office reply may have moved it.
        where: { id: r.id, organizationId: r.organizationId, status: "ACTIVE", currentStep: r.currentStep, nextActionAt: r.nextActionAt },
        data:
          then.next === "hold"
            ? { status: "UNKNOWN", nextActionAt: null }
            : { nextActionAt: then.at, ...(then.next === "go on" && { currentStep: step.order }) },
      });
      deferred++;
      continue;
    }

    // An email step added since the pause above (CAL-126). Before the window
    // check and the "no email address" skip, which would move the recipient on.
    if (step.kind === "EMAIL" && !coldSendingEnabled()) {
      await pauseOutreachSequence(r.organizationId, seq.id, COLD_EMAIL_OFF_ACTION);
      continue;
    }

    // They replied, and we can't read it yet: no email and no call (CAL-031).
    if (r.email && (await hasUnreadReply(prisma, r.organizationId, r.email))) {
      await updateRecipient(r, { nextActionAt: new Date(Date.now() + RETRY_AFTER_MS) });
      deferred++;
      continue;
    }

    // Window check applies to EMAIL only — calls have their own TCPA logic
    // server-side in calling-service. WAIT also bypasses.
    if (step.kind === "EMAIL" && !isWithinWindow(new Date(), seq, null)) {
      const next = nextWindowStart(new Date(), seq, null);
      await updateRecipient(r, { nextActionAt: next });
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
      await updateRecipient(r, advanceData);
      dispatched++;
      continue;
    }

    if (step.kind === "EMAIL") {
      if (!r.email) {
        // Recipient has no email — skip the step.
        await updateRecipient(r, advanceData);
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
          stepOrder: step.order,
        });
        if (result.kind === "sent" || (result.kind === "taken" && result.state === "ACCEPTED")) {
          await updateRecipient(r, { ...advanceData, lastEmailSendId: result.coldSendId });
        } else if (result.kind === "unknown" || (result.kind === "taken" && result.state === "UNKNOWN")) {
          logger.warn({ recipientId: r.id }, "[outreach] EMAIL step result unknown; recipient held");
          await updateRecipient(r, { status: "UNKNOWN", nextActionAt: null });
        } else if (result.kind === "gone") {
          logger.info({ recipientId: r.id }, "[outreach] recipient or sequence changed; not emailed");
        } else if (result.kind === "pause") {
          if (result.stop) await updateRecipient(r, { status: "STOPPED", nextActionAt: null });
          await pauseOutreachSequence(r.organizationId, seq.id, result.action);
        } else if (result.kind === "suppressed") {
          // As cold email does. Left ACTIVE, they would be looked at again for good.
          await updateRecipient(r, { status: "UNSUBSCRIBED", nextActionAt: null });
        } else if (result.kind === "refused" && result.retry === "never") {
          logger.warn({ recipientId: r.id }, "[outreach] EMAIL step refused; recipient stopped");
          await updateRecipient(r, { status: "STOPPED", nextActionAt: null });
        } else if (result.kind === "refused" && result.retry === "later") {
          await updateRecipient(r, { nextActionAt: new Date(Date.now() + RETRY_AFTER_MS) });
        } else {
          logger.warn(
            { recipientId: r.id, error: result.kind === "refused" ? result.error : "claimed" },
            "[outreach] EMAIL step dispatch failed; deferring 5m",
          );
          await updateRecipient(r, { nextActionAt: new Date(Date.now() + CLAIMED_RECHECK_MS) });
        }
      } catch (err) {
        // Name only: the error's text can hold the address.
        logger.warn(
          { recipientId: r.id, err: (err as Error).name },
          "[outreach] EMAIL step failed; deferring 30m",
        );
        await updateRecipient(r, { nextActionAt: new Date(Date.now() + RETRY_AFTER_MS) });
      }
      dispatched++;
      continue;
    }

    if (step.kind === "CALL") {
      if (!r.phone) {
        await updateRecipient(r, advanceData);
        dispatched++;
        continue;
      }
      const result = await dispatchCallStep({
        recipientId: r.id,
        organizationId: r.organizationId,
        sequenceId: seq.id,
        step: step.order,
        phone: r.phone,
        callPrompt: step.callPrompt,
        callMaxDurationSec: step.callMaxDurationSec,
        vars: (r.vars as Record<string, unknown>) ?? {},
      });
      if (result.next === "advance") {
        refusedInARow.delete(seq.id);
        await updateRecipient(r, { ...advanceData, lastCallLogId: result.callLogId });
      } else if (result.next === "unknown") {
        logger.warn({ recipientId: r.id }, "[outreach] CALL step result unknown; recipient held");
        await updateRecipient(r, { status: "UNKNOWN", nextActionAt: null });
      } else if (result.next === "stop") {
        logger.warn({ recipientId: r.id, error: result.error }, "[outreach] CALL step refused; recipient stopped");
        await updateRecipient(r, { status: "STOPPED", nextActionAt: null });
        if (result.rejected) {
          const refused = (refusedInARow.get(seq.id) ?? 0) + 1;
          refusedInARow.set(seq.id, refused);
          if (refused >= MAX_REFUSED) {
            refusedInARow.delete(seq.id);
            await pauseOutreachSequence(r.organizationId, seq.id, "WORK_PAUSED_CALLS_REFUSED");
          }
        }
      } else if (result.next === "later") {
        await updateRecipient(r, { nextActionAt: result.at });
        deferred++;
        continue;
      } else if (result.next === "pause") {
        await pauseOutreachSequence(r.organizationId, seq.id, result.action);
      } else {
        logger.warn(
          { recipientId: r.id, error: result.error },
          "[outreach] CALL step dispatch failed; deferring 5m",
        );
        await updateRecipient(r, { nextActionAt: new Date(Date.now() + 5 * 60_000) });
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
