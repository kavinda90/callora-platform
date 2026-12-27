/**
 * Demo call routes.
 *
 *   - GET  /api/demo/history   → last 10 demo calls for the org
 *   - POST /api/demo/call      → start a call against the __DEMO__ campaign and
 *                                answer with its id (the lead's) within seconds
 *   - GET  /api/demo/call/:id  → how that call stands, and its result
 *
 * The call is claimed like every other one, so a second press doesn't dial again
 * (CAL-208). The page may choose the id, and the same id sent again starts
 * nothing. The result is saved by the Vapi webhook and qualified by
 * campaign-service's `callCompleted` job.
 */
import express, { Request, Response } from "express";
import { z } from "zod";
import {
  prisma,
  isOrgClosed,
  parsePhone,
  PHONE_NOT_CALLABLE,
  PHONE_PROBLEMS,
  QuotaError,
  QuotaExceededError,
  refusalAnswer,
} from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";
import { VapiService } from "../services/vapi.js";
import { VapiCallError, VapiError } from "../services/vapiClient.js";
import { CallClaimRefused, DEMO_RUNNING_MS, latestDemo, type OpenCall } from "../services/callClaim.js";
import { queueCallCompleted } from "../services/callCompleted.js";
import { saveFinalOptOut } from "../services/callSignals.js";
import { OutsideCallingHoursError } from "../compliance/callingHours.js";
import { TimedOutError, within } from "../lib/within.js";

const router = express.Router();
const BLOCKED = "Organization access blocked.";
// The page takes an answer without an explanation for a lost one, so the 402 of
// `authenticate` needs one too.
router.use("/call", (_req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body: unknown) => json(res.statusCode === 402 ? { explanation: BLOCKED, ...(body as object) } : body);
  next();
});
router.use(authenticate);

const DEMO = "__DEMO__";
/** The page gives up after 15 seconds. */
const DIAL_WAIT_MS = 8_000;
/** For reading a lost call before the dial; both waits must fit into the page's. */
const READ_WAIT_MS = 5_000;
/** After this long since the call's end, no analysis is expected any more. */
const ANALYSIS_WAIT_MS = 10 * 60_000;
/** Vapi is asked about one open call this often at most, however many pages wait for it. */
const ASK_VAPI_MS = 15_000;
const STOP_ASKING_MS = 24 * 60 * 60_000;
/** When Vapi was last asked, by call log. Exported for the tests. */
export const lastAsked = new Map<string, number>();

interface DemoCallBody {
  phone?: string;
  name?: string;
  description?: string;
  firstMessage?: string;
  /** Chosen by the page; becomes the lead's id. */
  id?: string;
}

const callId = z.string().uuid();
const BAD_ID = "Invalid 'id'";

function validateDemoBody(body: unknown): { ok: true; data: Required<Pick<DemoCallBody, "phone" | "name">> & DemoCallBody } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "Missing body" };
  const b = body as DemoCallBody;
  if (typeof b.phone !== "string" || b.phone.length < 7) {
    return { ok: false, error: "Invalid 'phone' (min length 7)" };
  }
  if (typeof b.name !== "string" || b.name.length < 1) {
    return { ok: false, error: "Invalid 'name'" };
  }
  if (b.id !== undefined && !callId.safeParse(b.id).success) return { ok: false, error: BAD_ID };
  return { ok: true, data: { phone: b.phone, name: b.name, description: b.description, firstMessage: b.firstMessage, id: b.id } };
}

// GET /demo/history — last 10 demo calls for this org
router.get("/history", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    // By name: two first demos at once can each have made a __DEMO__ campaign.
    const logs = await prisma.callLog.findMany({
      where: { lead: { organizationId, campaign: { name: DEMO } } },
      include: { lead: { select: { businessName: true, phone: true } } },
      orderBy: { createdAt: "desc" },
      take: 10,
    });
    // Last: no words once the organisation is marked for deletion (CAL-070).
    if (await isOrgClosed(organizationId)) return refuse(res, 402, "Organization access blocked", BLOCKED);
    res.json(logs);
  } catch (error: unknown) {
    logFailure("Demo history error:", error);
    res.status(500).json({ error: "Could not load the demo calls" });
  }
});

/** Name and code only: an error's text can quote a number or a transcript. */
function logFailure(what: string, err: unknown): void {
  const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
  console.error(what, name, code);
}

function refuse(res: Response, status: number, error: string, explanation: string) {
  return res.status(status).json({ error, explanation });
}

/** The same answer for a bad id and for one that is taken: it tells nothing. */
const refuseId = (res: Response) => refuse(res, 400, BAD_ID, "Nobody was called. Reload the page and try again.");

const demoLead = (organizationId: string, id: string) =>
  prisma.lead.findFirst({
    where: { id, organizationId, campaign: { name: DEMO } },
    select: { id: true, createdAt: true },
  });

const UNCERTAIN =
  "We never learned what happened to the last demo call to this number, so we won't call it again. Nobody was called now.";

/** Answers a refusal: nobody was called. False if the error is something else. */
function sendRefusal(res: Response, err: unknown): boolean {
  const { name, message, source } = (err ?? {}) as { name?: string; message?: string; source?: unknown };
  if (err instanceof QuotaError || err instanceof QuotaExceededError) {
    const { status, blocked } = err as { status?: number; blocked?: boolean };
    refuse(
      res,
      status ?? 429,
      message ?? "quota_exceeded",
      blocked ? "Your account can't place calls right now." : "Your plan has no calls left this month.",
    );
  } else if (err instanceof OutsideCallingHoursError) {
    refuse(res, 409, err.message, err.message);
  } else if (err instanceof VapiCallError) {
    if (err.outcome === "rejected") {
      refuse(res, 422, "call_rejected", "Nobody was called: the calling service refused this call.");
    } else {
      refuse(res, 503, "vendor_unavailable", "Nobody was called: calls can't be placed right now. Try again in a few minutes.");
    }
  } else if (name === "DNCBlockedError") {
    refuse(
      res,
      409,
      name,
      String(source).startsWith("compliance_check_failed")
        ? "Nobody was called: we couldn't check the do-not-call lists. Try again in a few minutes."
        : "Nobody was called: this number has opted out or is blocked by a do-not-call rule.",
    );
  } else if (name === "ConsentRequiredError") {
    refuse(res, 409, name, "Nobody was called: there is no consent to call this number.");
  } else if (name === "TrialCallCapExceededError") {
    refuse(res, 409, name, "Nobody was called: your trial's call limit is reached.");
  } else if (name === "NoAvailableNumberError") {
    refuse(res, 409, name, "Nobody was called: no phone number is free to call from right now.");
  } else if (name === "NumberNotProvisionedError") {
    refuse(res, 409, name, "Nobody was called: your phone number is still being prepared. Try again in a moment.");
  } else if (name === "SystemPromptMissingError") {
    refuse(res, 409, name, "Nobody was called: set your AI caller's instructions under Settings first.");
  } else {
    const refusal = refusalAnswer(err);
    if (!refusal) return false;
    refuse(res, refusal.status, refusal.error, refusal.explanation);
  }
  return true;
}

// POST /demo/call
router.post("/call", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const validated = validateDemoBody(req.body);
  if (!validated.ok) {
    if (validated.error === BAD_ID) return refuseId(res);
    return refuse(res, 400, validated.error, "Nobody was called: enter a name and a phone number.");
  }
  const { phone, name, description, id } = validated.data;
  // Before a campaign or lead is created (CAL-097).
  const number = parsePhone(phone);
  if ("problem" in number || !number.callable) {
    const text = "problem" in number ? PHONE_PROBLEMS[number.problem] : PHONE_NOT_CALLABLE;
    return refuse(res, 400, text, text);
  }

  try {
    // The same press sent again: nothing is dialled or charged.
    if (id && (await demoLead(organizationId, id))) return res.status(202).json({ id });

    // Read before the claim: of two requests with the same number, the claim's
    // unique key lets one through.
    const latest = await latestDemo(organizationId, number.e164);
    if (latest.running) {
      return res
        .status(202)
        .json({ id: latest.running, ...(latest.running !== id && { alreadyRunning: true }) });
    }
    if (latest.uncertain) return refuse(res, 409, "call_result_unknown", UNCERTAIN);
    if (latest.lost && !isSandbox(latest.lost.vapiCallId)) {
      // The person may have opted out in it: read it first. The dial's own check then refuses.
      try {
        if ((await within(fetchLostResult(organizationId, latest.lost), READ_WAIT_MS)) === "running") {
          // No call lasts a day: Vapi will never say how this one ended.
          if (Date.now() - latest.lost.createdAt.getTime() > STOP_ASKING_MS) {
            return refuse(res, 409, "call_result_unknown", UNCERTAIN);
          }
          return refuse(res, 409, "call_running", "Nobody was called: the last demo call to this number is still running.");
        }
      } catch (err: unknown) {
        // Vapi doesn't have it any more, so there is nothing left to learn.
        if (!(err instanceof VapiError && (err.httpStatus === 404 || err.httpStatus === 410))) {
          logFailure("[demo] reading the last call failed:", err);
          return refuse(
            res,
            503,
            "last_call_unreadable",
            "Nobody was called: we couldn't check how the last demo call to this number ended. Try again in a few minutes.",
          );
        }
      }
    }

    // Load org for AI caller config — Vapi keys come from the platform, so
    // we no longer require BYOK keys to be present.
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
    });
    if (!org) return refuse(res, 404, "Organization not found", "Nobody was called: your organisation wasn't found.");
    // Marked for deletion since the request came in: nothing more is written (CAL-070).
    if (org.gdprDeletedAt) return refuse(res, 402, "Organization access blocked", BLOCKED);

    // Auto-create a DEMO campaign per org (idempotent)
    let demoCampaign = await prisma.campaign.findFirst({
      where: { organizationId, name: DEMO },
    });
    if (!demoCampaign) {
      demoCampaign = await prisma.campaign.create({
        data: {
          name: DEMO,
          type: "AI",
          status: "RUNNING",
          organizationId,
        },
      });
    }

    // Create a temporary lead for the demo call
    let lead: { id: string };
    try {
      lead = await prisma.lead.create({
        data: {
          id,
          businessName: name,
          phone,
          address: description ?? null,
          campaignId: demoCampaign.id,
          organizationId,
          status: "NEW",
          // Demo calls assume tenant-supplied number → mark consent so the
          // standard preflight does not block the call.
          consentGiven: true,
        },
      });
    } catch (err: unknown) {
      if (!id || (err as { code?: unknown }).code !== "P2002") throw err;
      // Ours: the same press, at the same moment. Anyone else's: not said.
      return (await demoLead(organizationId, id)) ? res.status(202).json({ id }) : refuseId(res);
    }

    const orgAiConfig = {
      aiCallerName: org.aiCallerName,
      aiCallerCompany: org.aiCallerCompany,
      aiCallerPhone: org.aiCallerPhone,
      aiSystemPrompt: org.aiSystemPrompt,
    };
    const dialing = new VapiService().placeCall(phone, name, orgAiConfig, organizationId, lead.id, {
      kind: "demo",
      attempt: latest.attempt,
    });
    try {
      // The race keeps handling `dialing`, so a later failure is not unhandled;
      // placeCall has recorded it by then.
      await within(dialing, DIAL_WAIT_MS);
    } catch (err: unknown) {
      if (err instanceof TimedOutError) {
        dialing.catch((late: unknown) => logFailure("[demo] dial failed after the answer:", late));
      } else if (err instanceof CallClaimRefused) {
        const now = await latestDemo(organizationId, number.e164);
        if (now.running) return res.status(202).json({ id: now.running, alreadyRunning: true });
        return refuse(res, 409, err.code, "This number was just called.");
      } else if (!(err instanceof VapiCallError && err.outcome === "unknown")) {
        throw err;
      }
    }
    res.status(202).json({ id: lead.id });
  } catch (error: unknown) {
    if (sendRefusal(res, error)) return;
    logFailure("Demo call error:", error);
    res.status(500).json({ error: "Demo call failed" });
  }
});

/**
 * Reads how an open call ended from Vapi, for a webhook that never came. "saved":
 * the call log may have changed. "empty": it ended, with nothing to save as its result.
 */
async function fetchLostResult(organizationId: string, log: Omit<OpenCall, "createdAt">): Promise<"running" | "empty" | "saved"> {
  const result = await new VapiService().fetchCallStatus(log.vapiCallId);
  if (result.status === "IN_PROGRESS") return "running";

  // As in the webhook: before anything else, also for a closed organisation (CAL-096).
  await saveFinalOptOut({
    vapiCallId: log.vapiCallId,
    transcript: result.transcript ?? null,
    summary: result.summary ?? null,
    voicemail: result.status === "VOICEMAIL",
  });

  // Without a transcript the job would run on nothing, and its id would block
  // the webhook's later one.
  if (result.status === "COMPLETED" && !result.transcript) return "empty";

  const closed = await isOrgClosed(organizationId);
  const { count } = await prisma.callLog.updateMany({
    // Only while it is still open: the webhook may have saved more already.
    where: { id: log.id, status: "IN_PROGRESS" },
    data: {
      status: result.status,
      duration: result.durationSeconds || undefined,
      cost: result.cost,
      costBreakdown: (result.costBreakdown as object | undefined) ?? undefined,
      vapiCostCents: typeof result.cost === "number" ? Math.round(result.cost * 100) : undefined,
      ...(!closed && { transcript: result.transcript, summary: result.summary }),
    },
  });
  if (count === 0 || closed) return "saved";

  // Deleted since the check above: the erase may already have passed this row (CAL-106).
  // If that can't be read, the job goes out all the same: it checks the mark itself,
  // and nothing would queue it later.
  const closedNow = await isOrgClosed(organizationId).catch((err: unknown) => {
    logFailure("[demo] checking the organisation failed:", err);
    return false;
  });
  if (closedNow) {
    await prisma.callLog.update({
      where: { id: log.id },
      data: { transcript: "[REDACTED]", summary: "[REDACTED]" },
    });
    return "saved";
  }
  await queueCallCompleted(log.vapiCallId, log.id, log.leadId);
  return "saved";
}

const isSandbox = (vapiCallId: string) => vapiCallId.startsWith("sandbox_");

/** True at most once per `ASK_VAPI_MS` for a call; the time counts from the question. */
function mayAskVapi(logId: string): boolean {
  const now = Date.now();
  if (now - (lastAsked.get(logId) ?? 0) < ASK_VAPI_MS) return false;
  if (lastAsked.size >= 1_000) {
    for (const [id, at] of lastAsked) if (now - at >= ASK_VAPI_MS) lastAsked.delete(id);
  }
  lastAsked.set(logId, now);
  return true;
}

/** What the page shows for a demo lead of this organisation. */
async function demoState(organizationId: string, lead: { id: string; createdAt: Date }) {
  const newestLog = () =>
    prisma.callLog.findFirst({
      where: { leadId: lead.id, lead: { organizationId } },
      orderBy: { createdAt: "desc" },
    });
  let log = await newestLog();
  // The call's own claim: the qualification's is on the same lead, as EMAIL.
  const attempt = await prisma.contactAttempt.findFirst({
    where: { organizationId, leadId: lead.id, channel: "CALL" },
    orderBy: { claimedAt: "desc" },
    select: { state: true, claimedAt: true },
  });
  const age = (at: Date) => Date.now() - at.getTime();

  if (
    log?.status === "IN_PROGRESS" &&
    log.vapiCallId &&
    !isSandbox(log.vapiCallId) &&
    age(log.createdAt) > 30_000 &&
    age(log.createdAt) < STOP_ASKING_MS &&
    mayAskVapi(log.id)
  ) {
    try {
      const read = await fetchLostResult(organizationId, { id: log.id, vapiCallId: log.vapiCallId, leadId: lead.id });
      if (read === "saved") {
        log = await newestLog();
      }
    } catch (err: unknown) {
      logFailure("[demo] reading a lost call failed:", err);
    }
  }

  if (!log || log.status === "IN_PROGRESS") {
    if (!log && (!attempt || attempt.state === "RELEASED")) {
      // Young and unclaimed: the checks before the claim are still running.
      return !attempt && age(lead.createdAt) < 60_000
        ? { state: "IN_PROGRESS" }
        : { state: "NOT_CALLED", explanation: "Nobody was called." };
    }
    const since = attempt?.claimedAt ?? log?.createdAt ?? lead.createdAt;
    if (age(since) >= DEMO_RUNNING_MS) {
      return { state: "UNKNOWN", explanation: "We couldn't find out how this call ended." };
    }
    return attempt?.state === "UNKNOWN"
      ? { state: "IN_PROGRESS", explanation: "We haven't heard back yet whether the call started." }
      : { state: "IN_PROGRESS" };
  }

  const analysis = {
    sentiment: "NEUTRAL",
    interestScore: 0,
    summary: log.summary ?? (log.status === "COMPLETED" ? "There is no summary of this call." : "Call did not complete."),
    nextSteps: "Try calling again.",
    isQualified: false,
  };
  let analyzing = false;
  // A sandbox call is made-up text: it is never sent to be qualified.
  if (log.status === "COMPLETED" && log.transcript && !(log.vapiCallId && isSandbox(log.vapiCallId))) {
    const claim = await prisma.contactAttempt.findFirst({
      where: { stepKey: `after-call:${log.id}`, organizationId },
      select: { state: true },
    });
    // The job isn't tried again after some refusals, or may never have been queued.
    analyzing =
      (!claim || claim.state === "CLAIMED" || claim.state === "RELEASED") &&
      age(log.createdAt) - log.duration * 1000 < ANALYSIS_WAIT_MS;
    if (claim?.state === "ACCEPTED") {
      // Read after the claim: the score is written before the claim is settled.
      const scored = await prisma.lead.findFirst({
        where: { id: lead.id, organizationId },
        select: { interestScore: true },
      });
      analysis.interestScore = scored?.interestScore ?? 0;
      analysis.isQualified = analysis.interestScore > 6;
      analysis.nextSteps = "Follow up.";
    }
  }
  return {
    state: "DONE",
    result: {
      status: log.status,
      durationSeconds: log.duration,
      transcript: log.transcript ?? undefined,
      cost: log.cost ?? undefined,
      analysis,
    },
    analyzing,
  };
}

// GET /demo/call/:id — the id the POST answered with
router.get("/call/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const lead = await demoLead(organizationId, String(req.params.id));
    if (!lead) return refuse(res, 404, "Not found", "We found no demo call for this request.");

    const body = await demoState(organizationId, lead);
    // Last: no words once the organisation is marked for deletion (CAL-070).
    if (await isOrgClosed(organizationId)) {
      return refuse(res, 402, "Organization access blocked", BLOCKED);
    }
    res.json(body);
  } catch (error: unknown) {
    logFailure("Demo result error:", error);
    res.status(500).json({ error: "Could not load the demo call" });
  }
});

export default router;
