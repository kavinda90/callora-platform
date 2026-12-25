import { Job } from "bullmq";
import { prisma, assertWithinQuota, reportError } from "@callora/shared";
import { redisConnection, publishCampaignProgress, callQueue } from "../lib/queue.js";
import {
  isWithinAllowedWindow,
  nextAllowedWindow,
  inferStateFromAreaCode,
} from "../lib/callWindow.js";

/**
 * Fire-and-forget campaign worker.
 *
 * Per lead:
 *   1. Check quota and cancellation flag.
 *   2. POST to calling-service /internal/call to start the Vapi call.
 *      calling-service creates a CallLog row keyed on vapiCallId. We upsert
 *      the same row defensively in case calling-service was restarted between
 *      placing the call and writing the row.
 *   3. Mark the Lead as CALLED + bump callAttempts.
 *   4. Move on to the next lead. We do NOT poll — the Vapi webhook drives
 *      completion via a `callCompleted` BullMQ job consumed by
 *      callCompletedWorker (Gemini summary, qualified-lead email, etc.).
 *
 * Preserved semantics from the previous polling implementation:
 *   - Quota exhaustion → campaign status PAUSED_QUOTA, return early.
 *   - Blocked organisation (overdue, suspended, cancelled) → the same, plus
 *     one audit row. A pause never replaces CANCELLED (CAL-124).
 *   - Cancellation flag in Redis → campaign status CANCELLED, return early.
 *   - Missing platform Vapi credentials → campaign status FAILED.
 *   - Per-lead failures are isolated; the lead is marked FAILED and the
 *     worker continues with the rest of the campaign.
 */

const CALLING_SERVICE_URL = process.env.CALLING_SERVICE_URL!;

// Platform-owned infrastructure keys. Tenants no longer supply Vapi/Gemini/
// Google Maps credentials — Callora is fully managed.
const VAPI_KEY = process.env.VAPI_PRIVATE_KEY!;
const VAPI_PHONE_ID = process.env.VAPI_PHONE_NUMBER_ID!;

export interface CampaignCallJobData {
  campaignId: string;
  organizationId: string;
  leadIds: string[];
}

interface InitiateCallResponse {
  callLogId: string;
  vapiCallId: string;
}

/**
 * Stops a campaign where it is: PAUSED_QUOTA, leads untouched. A cancelled
 * campaign stays cancelled. For a blocked organisation the change is audited,
 * once however many jobs find it blocked (CAL-124).
 */
export async function pauseCampaign(
  campaignId: string,
  organizationId: string,
  blocked: boolean,
): Promise<void> {
  const { count } = await prisma.campaign.updateMany({
    where: { id: campaignId, organizationId, status: { notIn: ["CANCELLED", "PAUSED_QUOTA"] } },
    data: { status: "PAUSED_QUOTA" },
  });
  if (!blocked || count === 0) return;
  try {
    await prisma.auditLog.create({
      data: {
        actorType: "SYSTEM",
        actorId: "campaign-worker",
        organizationId,
        targetOrganizationId: organizationId,
        action: "WORK_PAUSED_ORG_BLOCKED",
        entity: "Campaign",
        entityId: campaignId,
      },
    });
  } catch (err) {
    // The pause stands: throwing here would end the campaign as FAILED.
    reportError("job", "campaign-service", err);
  }
}

export async function campaignWorker(job: Job<CampaignCallJobData>) {
  const { campaignId, organizationId, leadIds } = job.data;

  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: { organization: true },
  });

  if (!campaign || campaign.organizationId !== organizationId) {
    throw new Error(`Campaign ${campaignId} not found for org ${organizationId}`);
  }

  const org = campaign.organization;

  if (!VAPI_KEY || !VAPI_PHONE_ID) {
    await prisma.campaign.update({
      where: { id: campaignId },
      data: { status: "FAILED" },
    });
    throw new Error(
      "Platform Vapi credentials are not configured (VAPI_PRIVATE_KEY / VAPI_PHONE_NUMBER_ID)"
    );
  }

  await prisma.campaign.update({
    where: { id: campaignId },
    data: { status: "RUNNING" },
  });

  try {
    for (let index = 0; index < leadIds.length; index++) {
      const leadId = leadIds[index];

      const cancelled = await redisConnection.sismember(
        "cancelled_campaigns",
        campaignId
      );
      if (cancelled) {
        await prisma.campaign.update({
          where: { id: campaignId },
          data: { status: "CANCELLED" },
        });
        await redisConnection.srem("cancelled_campaigns", campaignId);
        return { status: "CANCELLED", processed: index };
      }

      try {
        await assertWithinQuota(organizationId, "call");
      } catch (quotaErr: any) {
        const blocked = quotaErr?.blocked === true;
        await pauseCampaign(campaignId, organizationId, blocked);
        console.warn(
          `Campaign ${campaignId} paused at lead ${index}: ${blocked ? "organisation blocked" : quotaErr.message}`
        );
        return { status: "PAUSED_QUOTA", processed: index };
      }

      const lead = await prisma.lead.findUnique({ where: { id: leadId } });
      if (!lead || !lead.phone) {
        continue;
      }

      // ----- Call-window enforcement (Phase 2 Agent 9) -----
      const state = lead.state ?? inferStateFromAreaCode(lead.phone) ?? null;
      if (!isWithinAllowedWindow(state)) {
        const next = nextAllowedWindow(state);
        const delayMs = Math.max(1, next.getTime() - Date.now());
        await prisma.lead.update({
          where: { id: lead.id },
          data: { status: "PENDING_CALL_WINDOW", nextCallAt: next },
        });
        await callQueue.add(
          "campaign-call",
          { campaignId, organizationId, leadIds: [lead.id] },
          { delay: delayMs }
        );
        await prisma.auditLog.create({
          data: {
            actorType: "SYSTEM",
            actorId: "campaign-worker",
            organizationId,
            targetOrganizationId: organizationId,
            action: "CALL_DEFERRED_WINDOW",
            entity: "Lead",
            entityId: lead.id,
            metadata: { state, nextCallAt: next.toISOString() } as any,
          },
        });
        continue;
      }

      // ----- Wave F1 — Best-time-to-call deferral (advisory) -----
      // If the lead has a learned best (hour, dow) and we're > 4 hours away
      // from it, push the call to that bucket. We don't defer when the
      // current bucket is "close enough" so warm leads still go fast.
      if (
        lead.bestCallHourLocal !== null &&
        lead.bestCallHourLocal !== undefined &&
        lead.bestCallDow !== null &&
        lead.bestCallDow !== undefined
      ) {
        const tz = lead.timezone || "America/New_York";
        try {
          const local = new Intl.DateTimeFormat("en-US", {
            timeZone: tz,
            weekday: "short",
            hour: "2-digit",
            hour12: false,
          }).formatToParts(new Date());
          const dowMap: Record<string, number> = {
            Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7,
          };
          const localDow = dowMap[local.find((p) => p.type === "weekday")?.value ?? "Mon"] ?? 1;
          const localHour = parseInt(local.find((p) => p.type === "hour")?.value ?? "10", 10);
          const hourGap = Math.abs(localHour - lead.bestCallHourLocal);
          const inBestBucket = localDow === lead.bestCallDow && hourGap <= 1;
          if (!inBestBucket && hourGap > 4) {
            // Defer to the predicted bucket (next occurrence).
            const targetMs = Date.now() + Math.max(2, hourGap) * 60 * 60 * 1000;
            const next = new Date(targetMs);
            await prisma.lead.update({
              where: { id: lead.id },
              data: { status: "PENDING_CALL_WINDOW", nextCallAt: next },
            });
            await callQueue.add(
              "campaign-call",
              { campaignId, organizationId, leadIds: [lead.id] },
              { delay: targetMs - Date.now() }
            );
            continue;
          }
        } catch {
          /* timezone parse failure → skip best-time deferral */
        }
      }

      // Wave F1 — pull a compact context blurb from enrichment to seed
      // Vapi's system prompt with lead-specific facts (industry, review
      // count, recent news). Prepended to whatever org-level prompt is
      // already configured.
      let dynamicPromptPrefix = "";
      const enr = (lead.enrichmentJson ?? null) as
        | {
            website?: { title?: string; description?: string };
            industry?: string;
            reviewSummary?: { rating?: number; count?: number };
          }
        | null;
      if (enr) {
        const bits: string[] = [];
        if (enr.industry) bits.push(`industry: ${enr.industry}`);
        if (enr.reviewSummary?.rating)
          bits.push(`reviews: ${enr.reviewSummary.rating}★ (${enr.reviewSummary.count ?? "?"})`);
        if (enr.website?.title) bits.push(`tagline: ${enr.website.title}`);
        if (bits.length) {
          dynamicPromptPrefix = `Context for this prospect — ${bits.join(" · ")}.\n\n`;
        }
      }

      try {
        // Initiate the Vapi call via calling-service. Vapi credentials live
        // on calling-service; we no longer forward them per-call.
        const startResp = await fetch(`${CALLING_SERVICE_URL}/internal/call`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            leadId: lead.id,
            organizationId,
            aiCallerName: org.aiCallerName,
            aiCallerCompany: org.aiCallerCompany,
            aiCallerPhone: org.aiCallerPhone,
            // Wave F3 — calling-service runs the prompt resolver. Send
            // (industry, persona) so it picks the right A/B variant; the
            // org's static prompt is the fallback when no variant matches.
            // promptPrefix is prepended after resolution so the lead-
            // specific enrichment context still leads the system message.
            industry: lead.industry ?? enr?.industry ?? null,
            persona: null,
            promptPrefix: dynamicPromptPrefix,
            aiSystemPrompt: org.aiSystemPrompt ?? "",
          }),
        });

        if (startResp.status === 451) {
          // Compliance block (consent missing, DNC). Per-lead skip — do NOT
          // pause the campaign, do NOT count against quota.
          let body: any = {};
          try { body = await startResp.json(); } catch { /* ignore */ }
          const isDnc = body?.error === "dnc_blocked";
          const leadStatus = isDnc ? "SKIPPED_DNC" : "SKIPPED_NO_CONSENT";
          const callStatus = isDnc ? "BLOCKED_DNC" : "BLOCKED_NO_CONSENT";
          await prisma.lead.update({
            where: { id: lead.id },
            data: { status: leadStatus },
          });
          await prisma.callLog.create({
            data: { leadId: lead.id, duration: 0, status: callStatus },
          });
          await prisma.auditLog.create({
            data: {
              actorType: "SYSTEM",
              actorId: "campaign-worker",
              organizationId,
              targetOrganizationId: organizationId,
              action: isDnc ? "CALL_BLOCKED_DNC" : "CALL_BLOCKED_NO_CONSENT",
              entity: "Lead",
              entityId: lead.id,
              metadata: body as any,
            },
          });
          continue;
        }
        if (startResp.status === 429) {
          // Calling-service refused: the org just crossed its VAPI_CALL quota,
          // or is blocked (`blocked: true`). Pause the whole campaign rather
          // than churn through the remaining leads as FAILED.
          const refusal = (await startResp.json().catch(() => null)) as { blocked?: unknown } | null;
          const blocked = refusal?.blocked === true;
          await pauseCampaign(campaignId, organizationId, blocked);
          console.warn(
            `[campaignWorker] campaign ${campaignId} paused: ${blocked ? "organisation blocked" : "calling-service returned 429"}`
          );
          return { status: "PAUSED_QUOTA", processed: index };
        }

        if (!startResp.ok) {
          throw new Error(
            `calling-service /internal/call returned ${startResp.status}`
          );
        }

        const { vapiCallId } = (await startResp.json()) as InitiateCallResponse;
        if (!vapiCallId) {
          throw new Error("calling-service did not return a vapiCallId");
        }

        // Defensive upsert. calling-service creates the CallLog itself, but
        // upserting keyed on the unique vapiCallId is idempotent and protects
        // us against transient races where a retry sees the row already.
        await prisma.callLog.upsert({
          where: { vapiCallId },
          create: {
            leadId: lead.id,
            duration: 0,
            status: "PENDING",
            vapiCallId,
          },
          update: {
            // Don't downgrade status if calling-service already wrote IN_PROGRESS.
            leadId: lead.id,
          },
        });

        await prisma.lead.update({
          where: { id: lead.id },
          data: {
            status: "CALLED",
            callAttempts: { increment: 1 },
          },
        });

        // Wave O2 — onboarding milestone: first call placed.
        await prisma.organization.updateMany({
          where: { id: organizationId, obFirstCallAt: null },
          data: { obFirstCallAt: new Date() },
        });

        // Usage incrementing happens inside calling-service (vapi.initiateCall
        // → meterAndCharge VAPI_CALL). The campaign worker no longer
        // double-counts here.
      } catch (leadErr: any) {
        console.error(
          `Lead ${leadId} failed in campaign ${campaignId}:`,
          leadErr?.message ?? leadErr
        );
        await prisma.lead
          .update({ where: { id: leadId }, data: { status: "FAILED" } })
          .catch(() => {});
      }

      await job.updateProgress({
        completed: index + 1,
        total: leadIds.length,
      });

      await publishCampaignProgress(campaignId, {
        event: "lead-dispatched",
        campaignId,
        leadId,
        completed: index + 1,
        total: leadIds.length,
      });
    }

    await prisma.campaign.update({
      where: { id: campaignId },
      data: { status: "COMPLETED" },
    });

    return { status: "COMPLETED", processed: leadIds.length };
  } catch (err: any) {
    console.error("[campaignWorker] fatal error for campaign", campaignId, err);
    await prisma.campaign
      .update({ where: { id: campaignId }, data: { status: "FAILED" } })
      .catch(() => {});
    throw err;
  }
}
