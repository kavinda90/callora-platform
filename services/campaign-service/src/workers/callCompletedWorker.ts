import { Job } from "bullmq";
import { claimStep, markAccepted, prisma, releaseStep, reportError, internalHeaders } from "@callora/shared";
import { NOT_CONNECTED, WAITING_STATUSES } from "../lib/campaignRun.js";
import { publishCampaignProgress } from "../lib/queue.js";

/**
 * Runs after the calling-service Vapi webhook records a final CallLog and
 * enqueues a `callCompleted` job. Responsible for:
 *   - Calling lead-service /internal/qualify on completed calls with a
 *     transcript (Gemini summary + interest score + lead status flip).
 *   - Setting Lead.status to PENDING_RETRY on NO_ANSWER / VOICEMAIL, due after the
 *     campaign's retry delay and only up to its maximum of retries (CAL-171).
 *   - Sending the qualified-lead email via notification-service.
 *   - Telling the customer's admins that someone asked for a person (CAL-301).
 *
 * A demo's lead (CAL-208) is only qualified, and then marked as called: no
 * milestone, email or retry.
 *
 * Safe to repeat (CAL-037): the qualification and its email happen once per call,
 * however often the job runs. Only a request that was certainly not made is tried
 * again.
 *
 * This used to live inline in campaignWorker but blocked the BullMQ worker for
 * minutes per call. Moving it here lets the campaign worker dispatch many
 * outbound calls quickly while the webhook drives the per-lead state machine.
 */

const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL!;
const APP_URL = process.env.TENANT_APP_ORIGIN ?? "http://localhost:3000";
const QUALIFY_TIMEOUT_MS = 60_000;
const EMAIL_TIMEOUT_MS = 20_000;
/** The step of a call's qualification: this and the call log's id. */
export const JUDGED_STEP = "after-call:";
/** An older call's email says when the call was. */
const LATE_MS = 24 * 60 * 60_000;
const NOT_TO_BE_CALLED = "Don't call: they are marked do-not-call. Read the conversation first.";
/** `/internal/qualify` answers after which no Gemini request was made. 503 is one too, and is tried again. */
const REFUSED = [400, 404, 409, 429];

export interface CallCompletedJobData {
  vapiCallId: string;
  callLogId: string;
  leadId: string;
}

interface QualifyResponse {
  interestScore: number;
  summary: string;
  status: "QUALIFIED" | "CALLED";
}

/** Never throws. False: the email was certainly not sent, so it may be tried again. */
async function sendOwnEmail(email: { template: string; to: string; data: object }): Promise<boolean> {
  try {
    const resp = await fetch(`${NOTIFICATION_SERVICE_URL}/internal/send-email`, {
      method: "POST",
      headers: internalHeaders(),
      // This worker runs every customer's calls: one that hangs must not hold them up.
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
      body: JSON.stringify(email),
    });
    if (resp.ok) return true;
    console.error(`[callCompletedWorker] ${email.template} email failed: HTTP ${resp.status}`);
    return resp.status !== 503;
  } catch (err) {
    report(err);
    const code = (err as { cause?: { code?: unknown } }).cause?.code;
    return !(typeof code === "string" && NOT_CONNECTED.includes(code));
  }
}

/**
 * Someone asked the AI for a person (CAL-301): one email to each of the customer's
 * admins, once per call. False: at least one was certainly not sent.
 */
async function sendCallBackEmails(
  lead: { id: string; organizationId: string; businessName: string; phone: string | null },
  callLogId: string,
): Promise<boolean> {
  const { organizationId } = lead;
  const asked: { argsJson: unknown }[] = await prisma.callToolEvent.findMany({
    where: { organizationId, callLogId, toolName: "request_call_back", errorMessage: null },
    orderBy: { createdAt: "asc" },
    select: { argsJson: true },
  });
  if (!asked.length) return true;
  if (!(await mayMention(lead))) {
    await warnOnCallBackTask(lead);
    return true;
  }
  const admins: { id: string; email: string | null; name: string | null }[] = await prisma.user.findMany({
    where: { organizationId, role: "ADMIN", emailVerified: true },
    select: { id: true, email: true, name: true },
  });

  const reasons = asked.map(({ argsJson }) => (argsJson as { reason?: unknown } | null)?.reason);
  const data = {
    businessName: lead.businessName,
    phone: lead.phone ?? "",
    reason: [...new Set(reasons.filter((r): r is string => typeof r === "string" && !!r.trim()))].join("\n").slice(0, 1_000),
    tasksUrl: `${APP_URL}/tasks`,
  };
  const sent = await Promise.all(admins.map(async ({ id, email, name }) => {
    if (!email) return true;
    const stepKey = `call-back-email:${callLogId}:${id}`;
    const claimId = await claimAfterCall(organizationId, lead.id, stepKey);
    if (!claimId) return true;
    const done = await sendOwnEmail({ template: "callBack", to: email, data: { ...data, adminName: name ?? "" } });
    await prisma
      .$transaction((tx: Tx) => (done ? markAccepted(tx, claimId, stepKey) : releaseStep(tx, claimId)))
      .catch(report);
    return done;
  }));
  return sent.every(Boolean);
}

/** They asked for a person and then not to be called: the open task must say so. */
async function warnOnCallBackTask(lead: { id: string; organizationId: string }): Promise<void> {
  const open = { organizationId: lead.organizationId, leadId: lead.id, completed: false, deletedAt: null };
  const tasks: { id: string; description: string | null }[] = await prisma.task.findMany({
    where: { ...open, title: { startsWith: "Call back: " } },
    select: { id: true, description: true },
  });
  for (const { id, description } of tasks) {
    if (description?.startsWith(NOT_TO_BE_CALLED)) continue;
    await prisma.task.updateMany({
      where: { ...open, id },
      data: { description: `${NOT_TO_BE_CALLED}\n${description ?? ""}`.trim() },
    });
  }
}

/** Read again right before an email: an opt-out or a deletion request may have come in. */
async function mayMention(lead: { id: string; organizationId: string }): Promise<boolean> {
  return !!(await prisma.lead.findFirst({
    where: {
      id: lead.id,
      organizationId: lead.organizationId,
      doNotCall: false,
      status: { not: "DO_NOT_CALL" },
      organization: { gdprDeletedAt: null },
    },
    select: { id: true },
  }));
}

/** Logs the error's name, code and place only: its text can quote a number or an address. */
const report = (err: unknown) => reportError("job", "campaign-service", err);

type Tx = Parameters<typeof claimStep>[0];

/**
 * The claim on a call's qualification and email (D-012). It is no contact: no
 * unit and no campaign, so it counts for nothing and holds no call up. Null: taken.
 */
async function claimAfterCall(
  organizationId: string,
  leadId: string,
  stepKey: string,
): Promise<string | null> {
  try {
    return await prisma.$transaction((tx: Tx) =>
      claimStep(tx, { organizationId, leadId, stepKey, destination: "", channel: "EMAIL", units: 0 }),
    );
  } catch (err) {
    // The error can quote the arguments, and BullMQ stores its text.
    throw Object.assign(new Error("after-call claim failed"), { code: (err as { code?: unknown }).code });
  }
}

/**
 * Asks lead-service for the qualification, once per call. Null: there is none to
 * act on. "no_room": the customer's AI usage or spending limit is used up; the claim
 * is released, and `judgeMissedCalls` finds it (CAL-287). Throws only when no
 * request was made, so that the job is tried again.
 */
async function qualifyOnce(
  lead: { id: string; organizationId: string },
  callLog: { id: string; transcript: string },
): Promise<QualifyResponse | "no_room" | null> {
  const url = process.env.LEAD_SERVICE_URL;
  // Before the claim, or every call would use its claim up.
  if (!url) {
    console.warn("[callCompletedWorker] LEAD_SERVICE_URL is not set: call not qualified");
    return null;
  }
  const stepKey = `${JUDGED_STEP}${callLog.id}`;
  const claimId = await claimAfterCall(lead.organizationId, lead.id, stepKey);
  if (!claimId) {
    const taken = await prisma.contactAttempt
      .findFirst({ where: { stepKey, organizationId: lead.organizationId }, select: { state: true } })
      .catch(() => null);
    // Asked before, but the answer never came: this call has no summary.
    if (taken?.state !== "ACCEPTED") console.warn(`[callCompletedWorker] call ${callLog.id} may have no summary`);
    return null;
  }

  const release = () => prisma.$transaction((tx: Tx) => releaseStep(tx, claimId)).catch(report);
  const notMade = async (): Promise<never> => {
    await release();
    throw new Error("qualification unavailable");
  };

  let resp: Response;
  try {
    resp = await fetch(`${url}/internal/qualify`, {
      method: "POST",
      headers: internalHeaders(),
      signal: AbortSignal.timeout(QUALIFY_TIMEOUT_MS),
      body: JSON.stringify({
        leadId: lead.id,
        organizationId: lead.organizationId,
        transcript: callLog.transcript,
        callLogId: callLog.id,
      }),
    });
  } catch (err) {
    const code = (err as { cause?: { code?: unknown } }).cause?.code;
    if (typeof code === "string" && NOT_CONNECTED.includes(code)) return notMade();
    // Maybe made: the claim stays, and the sweep marks it unknown.
    report(err);
    return null;
  }

  if (!resp.ok) {
    console.error(`[callCompletedWorker] /internal/qualify returned ${resp.status} for lead ${lead.id}`);
    if (resp.status === 503) return notMade();
    if (REFUSED.includes(resp.status)) await release();
    return resp.status === 429 ? "no_room" : null;
  }
  const answer = await resp.json().catch(report);
  await prisma.$transaction((tx: Tx) => markAccepted(tx, claimId, stepKey)).catch(report);
  return (answer as QualifyResponse | undefined) ?? null;
}

/**
 * After a call that reached nobody: due again after the campaign's delay. The
 * maximum counts the calls the campaign made to the number, whichever lead they
 * were for, and only one lead of a number waits at a time (CAL-171).
 */
async function rearmRetry(
  lead: { id: string; organizationId: string; campaignId: string; callAttempts: number },
  vapiCallId: string,
): Promise<void> {
  const { organizationId, campaignId } = lead;
  await prisma.$transaction(async (tx: Tx) => {
    // The campaign row first, then the lead: the lock order of the claim in calling-service.
    await tx.$queryRaw`
      SELECT "id" FROM "Campaign"
      WHERE "id" = ${campaignId} AND "organizationId" = ${organizationId}
      FOR NO KEY UPDATE`;
    // Only the lead's latest attempt may re-arm it: a replayed job would
    // otherwise order a call nobody asked for (CAL-081).
    const attempt = await tx.contactAttempt.findFirst({
      where: { vendorId: vapiCallId, organizationId, leadId: lead.id },
      select: { stepKey: true, destination: true },
    });
    if (attempt?.stepKey !== `lead:${lead.id}:${lead.callAttempts}`) return;
    const campaign = await tx.campaign.findFirst({
      where: { id: campaignId, organizationId },
      select: { maxRetryAttempts: true, retryDelayHours: true },
    });
    if (!campaign) return;

    // Both in the form the claim stored, so the same number compares equal.
    const toNumber: { leadId: string | null }[] = await tx.contactAttempt.findMany({
      where: {
        organizationId,
        campaignId,
        destination: attempt.destination,
        channel: "CALL",
        state: { not: "RELEASED" },
      },
      select: { leadId: true },
    });
    // `callAttempts` includes the first call, which is no retry.
    if (Math.max(lead.callAttempts, toNumber.length) > campaign.maxRetryAttempts) return;
    const others = toNumber.flatMap((a) => (a.leadId && a.leadId !== lead.id ? [a.leadId] : []));
    if (others.length) {
      const waiting = await tx.lead.findFirst({
        where: {
          id: { in: others },
          organizationId,
          campaignId,
          deletedAt: null,
          status: { in: [...WAITING_STATUSES, "CALLING"] },
        },
        select: { id: true },
      });
      if (waiting) return;
    }
    await tx.lead.updateMany({
      where: {
        id: lead.id,
        organizationId,
        callAttempts: lead.callAttempts,
        status: "CALLED",
        doNotCall: false,
      },
      data: {
        status: "PENDING_RETRY",
        nextCallAt: new Date(Date.now() + campaign.retryDelayHours * 60 * 60_000),
      },
    });
  });
}

/** The campaign of a call's lead. An old wrong link can name another customer's (CAL-120). */
function ownCampaign(lead: Pick<JudgedLead, "organizationId" | "campaign">): JudgedLead["campaign"] {
  return lead.campaign?.organizationId === lead.organizationId ? lead.campaign : null;
}

export interface JudgedLead {
  id: string;
  organizationId: string;
  businessName: string;
  phone: string | null;
  campaign: { id: string; name: string; organizationId: string } | null;
}

/** The AI's verdict on a finished call, and what follows from it. Once per call. */
export async function judgeCall(
  lead: JudgedLead,
  callLog: { id: string; transcript: string; createdAt: Date },
): Promise<QualifyResponse | "no_room" | null> {
  const campaign = ownCampaign(lead);
  const isDemo = campaign?.name === "__DEMO__";
  const q = await qualifyOnce(lead, callLog);

  // Nothing from here on may fail the job: the request has been made.
  if (q && q !== "no_room") {
    const isQualified = q.status === "QUALIFIED";

    // Wave O2 — onboarding milestone: first qualified lead.
    if (isQualified && !isDemo) {
      await prisma.organization
        .updateMany({
          where: { id: lead.organizationId, obFirstQualifiedAt: null },
          data: { obFirstQualifiedAt: new Date() },
        })
        .catch(report);
    }

    // lead-service /internal/qualify already updates Lead.status and
    // interestScore. Its summary is kept here, on the call.
    if (q.summary) {
      await prisma.callLog.update({ where: { id: callLog.id }, data: { summary: q.summary } }).catch(report);
    }

    // The AI's verdict is enough (D-022). Once per call: a repeated job gets no answer above.
    if (!isDemo && isQualified) {
      try {
        const late = Date.now() - callLog.createdAt.getTime() > LATE_MS;
        const adminUser = await prisma.user.findFirst({
          where: { organizationId: lead.organizationId, role: "ADMIN", emailVerified: true },
        });
        if (adminUser?.email && (await mayMention(lead))) {
          await sendOwnEmail({
            template: "qualifiedLead",
            to: adminUser.email,
            data: {
              adminName: adminUser.name ?? "",
              lead: { businessName: lead.businessName, phone: lead.phone ?? "", interestScore: q.interestScore ?? 0 },
              campaignName: campaign?.name ?? "",
              calledAt: late ? callLog.createdAt : undefined,
              leadUrl: campaign ? `${APP_URL}/campaigns/${campaign.id}` : `${APP_URL}/campaigns`,
            },
          });
        }
      } catch (err) {
        report(err);
      }
    }
  }
  return q;
}

export async function callCompletedWorker(job: Job<CallCompletedJobData>) {
  const { callLogId, leadId } = job.data;

  // Of this lead only: its transcript must not qualify another one.
  const callLog = await prisma.callLog.findFirst({ where: { id: callLogId, leadId } });
  if (!callLog) {
    console.warn(`[callCompletedWorker] CallLog ${callLogId} not found`);
    return { skipped: true };
  }

  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    include: { campaign: true, organization: true },
  });
  if (!lead) {
    console.warn(`[callCompletedWorker] Lead ${leadId} not found`);
    return { skipped: true };
  }
  // Organisation being deleted: no qualification, email or write (CAL-070).
  if (lead.organization?.gdprDeletedAt) return { skipped: true };

  const isCompleted = callLog.status === "COMPLETED";
  const campaign = ownCampaign(lead);
  const isDemo = campaign?.name === "__DEMO__";

  let interestScore = 0;
  let isQualified = false;

  // First: the qualification can take a minute, or fail and run the job again.
  const told = isDemo || (await sendCallBackEmails(lead, callLog.id).catch((err) => (report(err), false)));

  if (isCompleted && callLog.transcript) {
    const verdict = await judgeCall(lead, { ...callLog, transcript: callLog.transcript });
    if (verdict && verdict !== "no_room") {
      interestScore = verdict.interestScore ?? 0;
      isQualified = verdict.status === "QUALIFIED";
    }
  } else if (!isCompleted && !isDemo) {
    // For NO_ANSWER / VOICEMAIL / FAILED outcomes set retry/called state here
    // since lead-service is not invoked.
    if (callLog.status === "NO_ANSWER" || callLog.status === "VOICEMAIL") {
      if (callLog.vapiCallId && lead.campaignId) {
        await rearmRetry({ ...lead, campaignId: lead.campaignId }, callLog.vapiCallId).catch(report);
      }
    } else {
      // Never over a waiting status (a re-arm) or a call in progress or unknown.
      await prisma.lead
        .updateMany({
          where: {
            id: lead.id,
            organizationId: lead.organizationId,
            status: { notIn: [...WAITING_STATUSES, "CALLING", "CALL_UNKNOWN"] },
          },
          data: { status: "CALLED" },
        })
        .catch(() => {});
    }
  }

  // After the qualification: lead-service makes only a CALLED lead QUALIFIED, and
  // a demo counts as no qualified lead. NEW only, so an opt-out stays.
  if (isDemo) {
    await prisma.lead
      .updateMany({
        where: { id: lead.id, organizationId: lead.organizationId, status: "NEW" },
        data: { status: "CALLED" },
      })
      .catch(report);
  }

  if (campaign) {
    await publishCampaignProgress(campaign.id, {
      event: "call-completed",
      campaignId: campaign.id,
      leadId: lead.id,
      status: callLog.status,
      qualified: isQualified,
      interestScore,
    }).catch(report);
  }

  // Last, so that nothing above waits for it. What is done isn't repeated.
  if (!told) throw new Error("call-back email not sent");
  return { ok: true, qualified: isQualified };
}
