import { DelayedError, Job } from "bullmq";
import { prisma, assertWithinQuota, reportError, stopping, internalHeaders } from "@callora/shared";
import {
  CampaignCallJobData,
  NOT_CONNECTED,
  POSTPONED,
  WAITING_STATUSES,
  isWaiting,
  stopRun,
  untilGiveUp,
} from "../lib/campaignRun.js";
import { publishCampaignProgress } from "../lib/queue.js";
import {
  isWithinAllowedWindow,
  nextAllowedWindow,
  callStates,
} from "../lib/callWindow.js";
import { prospectContext } from "../lib/prospectContext.js";
import { quotaPause, recordRun, type PauseAction, type RunStopAction } from "../lib/stopReason.js";

/**
 * Fire-and-forget campaign worker.
 *
 * Safe to run again at any time (CAL-081). calling-service claims each call
 * before it asks Vapi, moves the lead on and writes the call log; this loop only
 * asks and acts on the answer. It does NOT poll: the Vapi webhook drives
 * completion.
 *
 * Before each lead: is this run still the campaign's current one, is there quota,
 * is the lead still waiting on the attempt the run was made for.
 *
 *   - Quota exhaustion → campaign status PAUSED_QUOTA, return early.
 *   - Blocked organisation (overdue, suspended, cancelled) → the same.
 *     Every pause and stop writes one audit row with its reason (CAL-167). A pause never replaces CANCELLED (CAL-124).
 *   - Cancelled, or started again → return without writing anything.
 *   - calling-service has no Vapi key → the same pause.
 *   - Vapi refuses several calls in a row for good → the same pause (CAL-307).
 *   - No lead is ever marked FAILED because of an exception. What could not be
 *     handled is left as it is and tried again 30 s later; after 20 rounds that
 *     handled nothing the campaign is STOPPED.
 *   - Shutdown, or the calling service being down, hands the job back.
 */

const CALLING_SERVICE_URL = process.env.CALLING_SERVICE_URL!;

export type { CampaignCallJobData };

const RETRY_MS = 30_000;
const HAND_BACK_MS = 1_000;
const MAX_EMPTY_ROUNDS = 20;
/** Refused for good, one after the other: the cause is then not the person (CAL-307). */
export const MAX_REFUSED = 5;

type Lead = NonNullable<Awaited<ReturnType<typeof prisma.lead.findFirst>>>;
type Organization = {
  aiCallerName: string | null;
  aiCallerCompany: string | null;
  aiCallerPhone: string | null;
  aiSystemPrompt: string | null;
};

type Outcome =
  | "called" // done with, and a call was made
  | "handled" // done with for this run
  | "refused" // the same: Vapi refused this call for good
  | "leftover" // left as it is, to be tried again
  | "no_number" // the same: there is no number to call from
  | "run_stopped"
  | "unavailable" // nothing was sent; the whole run waits
  | "busy" // the same, because Vapi has too many calls at once; never ends the run
  | "key_unavailable"
  | "not_set_up" // the company name or the AI's instructions are missing
  | "blocked"
  | "quota"
  | "trial_cap"
  | "spend_cap";

/** These pause the campaign, for this reason. */
const PAUSES: Partial<Record<Outcome, PauseAction>> = {
  blocked: "WORK_PAUSED_ORG_BLOCKED",
  quota: "WORK_PAUSED_CALL_QUOTA",
  trial_cap: "WORK_PAUSED_TRIAL_CALL_CAP",
  spend_cap: "WORK_PAUSED_SPEND_CAP",
  key_unavailable: "WORK_PAUSED_CALLING_OFF",
  not_set_up: "WORK_PAUSED_CALLER_NOT_SET_UP",
};

/** Name and code only: an error's text can quote a phone number. */
function safe(err: unknown): string {
  const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
  return [name, code].filter((v) => typeof v === "string").join(" ") || "Error";
}

/** Puts this same job back, so `Campaign.jobId` stays right and no stall is spent. */
export async function handBack(job: Job, token: string | undefined, delayMs: number): Promise<never> {
  await job.moveToDelayed(Date.now() + delayMs, token);
  throw new DelayedError();
}

/** Tries the run again later, or gives up after too many rounds that handled nothing. */
export async function retryRound(
  job: Job<CampaignCallJobData>,
  token: string | undefined,
  handled: number,
  why?: RunStopAction,
): Promise<{ status: "STOPPED"; processed: number }> {
  const emptyRounds = handled > 0 ? 0 : (job.data.emptyRounds ?? 0) + 1;
  if (emptyRounds >= MAX_EMPTY_ROUNDS) {
    await stopRun(job.data.campaignId, job.data.organizationId, job.id as string, why);
    return { status: "STOPPED", processed: handled };
  }
  await job.updateData({ ...job.data, emptyRounds });
  return handBack(job, token, RETRY_MS);
}

/**
 * Stops a campaign where it is: PAUSED_QUOTA, leads untouched. A cancelled
 * campaign stays cancelled. The change is audited with its reason, once however
 * many jobs find the same (CAL-124, CAL-167).
 */
export async function pauseCampaign(
  campaignId: string,
  organizationId: string,
  action: PauseAction,
  /** Given by a run, so that an old copy can't pause a newer one. */
  jobId?: string,
  /** Given by the sweep, to pause only a campaign that is still in this status. */
  from?: "COMPLETED",
): Promise<void> {
  const { count } = await prisma.campaign.updateMany({
    where: { id: campaignId, organizationId, jobId, status: from ?? { notIn: ["CANCELLED", "PAUSED_QUOTA"] } },
    data: { status: "PAUSED_QUOTA" },
  });
  if (count > 0) await recordRun(campaignId, organizationId, action);
}

/** Writes only while the lead still waits on the attempt this run was made for. */
async function updateWaitingLead(
  lead: Lead,
  attempt: number,
  data: { status: string; nextCallAt?: Date },
): Promise<boolean> {
  const { count } = await prisma.lead.updateMany({
    where: {
      id: lead.id,
      organizationId: lead.organizationId,
      status: { in: WAITING_STATUSES },
      callAttempts: attempt,
    },
    data,
  });
  return count === 1;
}

/** When the lead's learned best time is far from now, the time to wait for. */
function bestTimeDeferral(lead: Lead): Date | null {
  if (
    lead.bestCallHourLocal === null ||
    lead.bestCallHourLocal === undefined ||
    lead.bestCallDow === null ||
    lead.bestCallDow === undefined
  ) {
    return null;
  }
  try {
    const local = new Intl.DateTimeFormat("en-US", {
      timeZone: lead.timezone || "America/New_York",
      weekday: "short",
      hour: "2-digit",
      hourCycle: "h23", // Node 20 calls midnight 24 with `hour12: false`
    }).formatToParts(new Date());
    const dowMap: Record<string, number> = {
      Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7,
    };
    const localDow = dowMap[local.find((p) => p.type === "weekday")?.value ?? "Mon"] ?? 1;
    const localHour = parseInt(local.find((p) => p.type === "hour")?.value ?? "10", 10);
    const hourGap = Math.abs(localHour - lead.bestCallHourLocal);
    const inBestBucket = localDow === lead.bestCallDow && hourGap <= 1;
    if (inBestBucket || hourGap <= 4) return null;
    return new Date(Date.now() + Math.max(2, hourGap) * 60 * 60 * 1000);
  } catch {
    // Timezone parse failure: no best-time deferral.
    return null;
  }
}

/** Call window, then best time, then the call itself. */
async function dialLead(
  lead: Lead,
  phone: string,
  attempt: number,
  campaignId: string,
  runId: string,
  org: Organization,
): Promise<Outcome> {
  const { organizationId } = lead;

  // ----- Call-window enforcement (Phase 2 Agent 9) -----
  const states = callStates(phone, lead.state);
  if (!isWithinAllowedWindow(states)) {
    const next = nextAllowedWindow(states);
    if (await updateWaitingLead(lead, attempt, { status: "PENDING_CALL_WINDOW", nextCallAt: next })) {
      await prisma.auditLog.create({
        data: {
          actorType: "SYSTEM",
          actorId: "campaign-worker",
          organizationId,
          targetOrganizationId: organizationId,
          action: "CALL_DEFERRED_WINDOW",
          entity: "Lead",
          entityId: lead.id,
          metadata: { state: states.join(" and "), nextCallAt: next.toISOString() },
        },
      });
    }
    return "handled";
  }

  // ----- Wave F1 — Best-time-to-call deferral (advisory) -----
  // Once only: a postponed lead that is due goes as soon as the window allows,
  // or best time could put it off for ever.
  const later = lead.status === POSTPONED ? null : bestTimeDeferral(lead);
  if (later) {
    await updateWaitingLead(lead, attempt, { status: "PENDING_CALL_WINDOW", nextCallAt: later });
    return "handled";
  }

  return placeCall(lead, phone, attempt, runId, org);
}

/**
 * Asks calling-service for the call and acts on its answer. The caller has
 * checked the calling window. `runId` is absent for a follow-up run.
 */
export async function placeCall(
  lead: Lead,
  phone: string,
  attempt: number,
  runId: string | undefined,
  org: Organization,
): Promise<Outcome> {
  const { organizationId } = lead;

  const dynamicPromptPrefix = prospectContext(lead.enrichmentJson);

  let resp: Response;
  try {
    // Vapi credentials live on calling-service; we don't forward them.
    resp = await untilGiveUp((signal) =>
      fetch(`${CALLING_SERVICE_URL}/internal/call`, {
        method: "POST",
        headers: internalHeaders(),
        signal,
        body: JSON.stringify({
          leadId: lead.id,
          organizationId,
          attempt,
          runId,
          aiCallerName: org.aiCallerName,
          aiCallerCompany: org.aiCallerCompany,
          aiCallerPhone: org.aiCallerPhone,
          // Wave F3 — calling-service runs the prompt resolver. Send
          // (industry, persona) so it picks the right A/B variant; the
          // org's static prompt is the fallback when no variant matches.
          // promptPrefix is prepended after resolution so the lead-
          // specific enrichment context still leads the system message.
          industry: lead.industry ?? (lead.enrichmentJson as { industry?: string } | null)?.industry ?? null,
          persona: null,
          promptPrefix: dynamicPromptPrefix,
          aiSystemPrompt: org.aiSystemPrompt ?? "",
        }),
      }),
    );
  } catch (err) {
    const code = (err as { cause?: { code?: unknown } }).cause?.code;
    if (typeof code === "string" && NOT_CONNECTED.includes(code)) return "unavailable";
    // A lost answer: asking again is safe, the claim sees to that.
    throw err;
  }

  if (resp.ok) {
    // Wave O2 — onboarding milestone: first call placed.
    await prisma.organization.updateMany({
      where: { id: organizationId, obFirstCallAt: null },
      data: { obFirstCallAt: new Date() },
    });
    return "called";
  }

  const body = (await resp.json().catch(() => null)) as
    | ({ error?: string; blocked?: unknown } & Record<string, string | null | undefined>)
    | null;
  const error = body?.error;

  if (resp.status === 451) {
    // Compliance block (consent, DNC, unreadable number). Per-lead skip — do NOT
    // pause the campaign, do NOT count against quota.
    // A number nobody can read, or in a country we don't call, is not an opt-out, and
    // is not shown as one (CAL-097, CAL-173).
    const [status, callStatus, action] =
      error !== "dnc_blocked"
        ? ["SKIPPED_NO_CONSENT", "BLOCKED_NO_CONSENT", "CALL_BLOCKED_NO_CONSENT"]
        : body?.source === "unreadable_phone_number" || body?.source === "country_not_called"
          ? ["INVALID_PHONE", "BLOCKED_INVALID_PHONE", "CALL_BLOCKED_INVALID_PHONE"]
          : ["SKIPPED_DNC", "BLOCKED_DNC", "CALL_BLOCKED_DNC"];
    const skipped = await updateWaitingLead(lead, attempt, { status });
    if (skipped) {
      await prisma.callLog.create({
        data: { leadId: lead.id, duration: 0, status: callStatus },
      });
      await prisma.auditLog.create({
        data: {
          actorType: "SYSTEM",
          actorId: "campaign-worker",
          organizationId,
          targetOrganizationId: organizationId,
          action,
          entity: "Lead",
          entityId: lead.id,
          metadata: body ?? {},
        },
      });
    }
    return "handled";
  }
  // Over quota, or blocked (`blocked: true`).
  if (resp.status === 429) {
    if (body?.blocked === true) return "blocked";
    if (error === "trial_call_cap_exceeded") return "trial_cap";
    return error === "spend_cap_exceeded" ? "spend_cap" : "quota";
  }
  if (resp.status === 409) {
    if (error === "run_stopped") return "run_stopped";
    if (error === "ai_caller_not_set_up") return "not_set_up";
    if (error === "already_handled" || error === "duplicate") return "handled";
  }
  // The lead is FAILED.
  if (resp.status === 422 && error === "call_rejected") return "refused";
  // Maybe made (CALL_UNKNOWN).
  if (resp.status === 504 && error === "result_unknown") return "handled";
  if (resp.status === 503 && (error === "vendor_unavailable" || error === "spend_cap_check_failed")) return "unavailable";
  if (resp.status === 503 && error === "vendor_busy") return "busy";
  if (resp.status === 503 && error === "vendor_key_unavailable") return "key_unavailable";

  console.warn(`[campaignWorker] lead ${lead.id} left as it is: calling-service answered ${resp.status}`);
  if (error === "number_not_provisioned" || error === "no_available_number") return "no_number";
  return "leftover";
}

export async function campaignWorker(job: Job<CampaignCallJobData>, token?: string) {
  const { campaignId, organizationId, leadIds, attempts } = job.data;
  const runId = job.id as string;

  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: { organization: true },
  });

  if (!campaign || campaign.organizationId !== organizationId) {
    throw new Error(`Campaign ${campaignId} not found for org ${organizationId}`);
  }

  const org = campaign.organization;

  let handled = 0;
  let leftovers = 0;
  // On the job, so that it is saved when a round is put back (not by a shutdown).
  let refused = job.data.refused ?? 0;
  let noNumber = false;

  try {
    for (let index = 0; index < leadIds.length; index++) {
      const leadId = leadIds[index];

      if (stopping.aborted) await handBack(job, token, HAND_BACK_MS);

      // Cancelled, or started again since: this copy has nothing more to do,
      // and must not write anything.
      const current = await prisma.campaign.findFirst({
        where: { id: campaignId, organizationId },
        select: { status: true, jobId: true },
      });
      if (current?.status !== "RUNNING" || current.jobId !== runId) {
        return { status: current?.status === "CANCELLED" ? "CANCELLED" : "SUPERSEDED", processed: index };
      }

      try {
        await assertWithinQuota(organizationId, "call");
      } catch (quotaErr: unknown) {
        const action = quotaPause(quotaErr);
        await pauseCampaign(campaignId, organizationId, action, runId);
        console.warn(`Campaign ${campaignId} paused at lead ${index}: ${action}`);
        return { status: "PAUSED_QUOTA", processed: index };
      }

      let outcome: Outcome;
      try {
        const lead = await prisma.lead.findFirst({ where: { id: leadId, organizationId, campaignId } });
        if (!lead?.phone || !isWaiting(lead)) continue;
        // A job queued before CAL-081 names no attempt: the lead as it is now.
        const attempt = attempts?.[index] ?? lead.callAttempts;
        if (lead.callAttempts !== attempt) continue;
        outcome = await dialLead(lead, lead.phone, attempt, campaignId, runId, org);
      } catch (err) {
        console.error(`Lead ${leadId} left as it is in campaign ${campaignId}: ${safe(err)}`);
        outcome = "leftover";
      }

      if (outcome === "run_stopped") return { status: "SUPERSEDED", processed: index };
      const pause = PAUSES[outcome];
      if (pause) {
        await pauseCampaign(campaignId, organizationId, pause, runId);
        console.warn(`[campaignWorker] campaign ${campaignId} paused: ${outcome}`);
        return { status: "PAUSED_QUOTA", processed: index };
      }
      if (outcome === "busy") {
        if (handled > 0) await job.updateData({ ...job.data, emptyRounds: 0 });
        return await handBack(job, token, RETRY_MS);
      }
      if (outcome === "unavailable") return await retryRound(job, token, handled, "WORK_STOPPED_UNAVAILABLE");
      if (outcome === "no_number") noNumber = true;
      if (outcome === "called") refused = 0;
      if (outcome === "refused") refused++;
      job.data.refused = refused;
      if (outcome === "refused" && refused >= MAX_REFUSED) {
        await pauseCampaign(campaignId, organizationId, "WORK_PAUSED_CALLS_REFUSED", runId);
        console.warn(`[campaignWorker] campaign ${campaignId} paused: ${refused} calls refused in a row`);
        return { status: "PAUSED_QUOTA", processed: index + 1 };
      }
      if (outcome === "handled" || outcome === "refused" || outcome === "called") handled++;
      else leftovers++;

      const progress = { completed: index + 1, total: leadIds.length };
      // Throws if Redis has lost the job; that must not end the run.
      await job.updateProgress(progress).catch(() => undefined);
      await publishCampaignProgress(campaignId, {
        event: "lead-dispatched",
        campaignId,
        leadId,
        ...progress,
      });
    }

    if (stopping.aborted && leftovers > 0) await handBack(job, token, HAND_BACK_MS);
    if (leftovers > 0) {
      // Some are done, so calls can be made: the reason is with the leads that are left (CAL-167).
      const why = noNumber ? "WORK_STOPPED_NO_NUMBER" : leftovers < leadIds.length ? "WORK_STOPPED_LEADS_LEFT" : "WORK_STOPPED_UNAVAILABLE";
      return await retryRound(job, token, handled, why);
    }

    await prisma.campaign.updateMany({
      where: { id: campaignId, organizationId, jobId: runId, status: "RUNNING" },
      data: { status: "COMPLETED" },
    });

    return { status: "COMPLETED", processed: leadIds.length };
  } catch (err: unknown) {
    if (err instanceof DelayedError) throw err;
    console.error(`[campaignWorker] run of campaign ${campaignId} interrupted: ${safe(err)}`);
    reportError("job", "campaign-service", err);
    // If this copy no longer holds the job, this throws and writes no status;
    // the sweep deals with a job that is really dead.
    return await retryRound(job, token, handled);
  }
}
