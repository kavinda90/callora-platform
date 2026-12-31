/**
 * Call-config tenant routes — Wave F2.
 *
 * Backs the AI's mid-call tools:
 *   /api/call-config/availability       AvailabilityRule CRUD
 *   /api/call-config/pricing            PricingItem CRUD
 *   /api/call-config/escalation         EscalationRoute CRUD
 *   /api/call-config/ai-opt-outs        do-not-call marks of the AI, and their undo
 *   /api/call-config/number             the organisation's own number (read-only)
 *   /api/call-config/bookings           CalendarBooking list (read-only)
 *   /api/call-config/tool-events        CallToolEvent list (read-only,
 *                                       analytics on what the AI invoked)
 *
 * All endpoints scope to req.user.organizationId.
 */

import express, { type NextFunction, type Request, type Response } from "express";
import { TRANSCRIPT_SEARCH_ENABLED } from "../lib/transcriptSearch.js";
import { z } from "zod";
import {
  prisma,
  logger,
  isOrgClosed,
  startConnection,
  finishConnection,
  CONNECT_COOKIES,
  reserveGemini,
  refusalAnswer,
  type GeminiBudget,
  sealToken,
  serverError,
  describeVendorError,
} from "@callora/shared";
import { authenticate, type AuthRequest, requireRole } from "../middleware/requireAuth.js";
import { auditChanges } from "../lib/auditChanges.js";
import { writeAuditLog } from "../lib/audit.js";
import { validateBody } from "../lib/validate.js";
import { listAiOptOuts, undoAiOptOut } from "../services/aiOptOuts.js";
import { buildAuthorizeUrl, exchangeCodeForTokens } from "../services/calendarSync.js";

const router = express.Router();
router.use(authenticate);
router.use(auditChanges);

// Public OAuth callback router — mounted on /api/calendar-oauth (no
// tenant auth) by app.ts so the browser redirect from Google/Microsoft
// can land. State is HMAC-signed so we trust the orgId out of it.
export const calendarOauthRouter = express.Router();

/** Leading identifier and status only, e.g. "google_token_exchange_failed:400". The rest can hold a vendor's response. */
function failureReason(err: unknown): string {
  return (err instanceof Error && /^\w{1,64}(?::\d{3})?/.exec(err.message)?.[0]) || "unknown";
}

/** Tells the person who asked why nothing was run; any other error is thrown on. */
function sendRefusal(res: Response, err: unknown) {
  const refusal = refusalAnswer(err);
  if (!refusal) throw err;
  return res.status(refusal.status).json({ error: refusal.error, explanation: refusal.explanation });
}

calendarOauthRouter.get("/callback", async (req: Request, res: Response) => {
  // The query is attacker-controlled and this page shares the app's domain:
  // never put any of it, or a vendor's error text, in the response (CAL-080).
  res.type("text/plain");
  const { code, state, error } = req.query;
  if (error) {
    return res.status(400).send("The connection was refused or cancelled. Close this page and try again from Callora.");
  }
  if (typeof code !== "string" || typeof state !== "string" || !code || !state) {
    return res.status(400).send("Missing code or state");
  }

  const decoded = finishConnection("calendar", state, req.headers.cookie);
  if (decoded === "invalid") return res.status(400).send("Invalid or expired state");
  if (decoded === "other_browser") {
    return res.status(400).send("This connection was started in another browser. Close this page and start again from Callora.");
  }
  const provider = decoded.provider === "OUTLOOK" ? "OUTLOOK" : "GOOGLE";
  // The browser needs it no more. The vendor takes each code only once.
  res.clearCookie(CONNECT_COOKIES.calendar.name, { path: CONNECT_COOKIES.calendar.path });

  try {
    // Before the code is exchanged: no connection for an organisation that is being deleted (CAL-070).
    if (await isOrgClosed(decoded.organizationId)) {
      return res.status(403).send("This organization can no longer connect a calendar.");
    }
    const tokens = await exchangeCodeForTokens(provider, code);
    const { id } = await prisma.calendarConnection.upsert({
      where: {
        organizationId_provider_accountEmail: {
          organizationId: decoded.organizationId,
          provider,
          accountEmail: tokens.email ?? "unknown@unknown",
        },
      },
      create: {
        organizationId: decoded.organizationId,
        provider,
        accountEmail: tokens.email ?? "unknown@unknown",
        accessToken: sealToken(tokens.accessToken),
        refreshToken: tokens.refreshToken && sealToken(tokens.refreshToken),
        tokenExpiresAt: new Date(Date.now() + (tokens.expiresIn - 30) * 1000),
        scope: tokens.scope,
        status: "ACTIVE",
      },
      update: {
        accessToken: sealToken(tokens.accessToken),
        refreshToken: tokens.refreshToken ? sealToken(tokens.refreshToken) : undefined,
        tokenExpiresAt: new Date(Date.now() + (tokens.expiresIn - 30) * 1000),
        scope: tokens.scope,
        status: "ACTIVE",
        errorMessage: null,
      },
    });
    if (decoded.userId) {
      await writeAuditLog({ user: decoded as AuthRequest["user"] }, "CALL_CONFIG_CREATE", "CalendarConnection", id, { provider });
    }
    const appUrl = process.env.TENANT_APP_ORIGIN || "http://localhost:3000";
    res.redirect(`${appUrl}/call-config?calendar=connected`);
  } catch (err) {
    logger.error({ reason: failureReason(err), err: describeVendorError(err) }, "[calendar] oauth callback failed");
    res.status(500).send("The connection could not be completed. Close this page and try again from Callora.");
  }
});

// ---------------------------------------------------------------------
// Availability rules
// ---------------------------------------------------------------------

const availabilitySchema = z.object({
  weekday: z.number().int().min(1).max(7),
  startTime: z.string().regex(/^\d{2}:\d{2}$/),
  endTime: z.string().regex(/^\d{2}:\d{2}$/),
  slotMinutes: z.number().int().min(5).max(240).optional(),
  minLeadMinutes: z.number().int().min(0).max(1440).optional(),
  timezone: z.string().min(1).max(64).optional(),
  active: z.boolean().optional(),
});

router.get("/availability", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const items = await prisma.availabilityRule.findMany({
    where: { organizationId },
    orderBy: [{ weekday: "asc" }, { startTime: "asc" }],
  });
  res.json({ items });
});

router.post(
  "/availability",
  validateBody(availabilitySchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof availabilitySchema>;
    const created = await prisma.availabilityRule.create({
      data: { organizationId, ...body },
    });
    res.status(201).json(created);
  },
);

router.patch(
  "/availability/:id",
  validateBody(availabilitySchema.partial()),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const r = await prisma.availabilityRule.updateMany({
      where: { id: req.params.id, organizationId },
      data: { ...req.body, updatedAt: new Date() }, // CAL-248: without a change, 0 are counted
    });
    if (!r.count) return res.status(404).json({ error: "not_found" });
    res.json({ ok: true });
  },
);

router.delete("/availability/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const r = await prisma.availabilityRule.deleteMany({
    where: { id: req.params.id, organizationId },
  });
  if (!r.count) return res.status(404).json({ error: "not_found" });
  res.status(204).end();
});

// ---------------------------------------------------------------------
// Pricing catalog
// ---------------------------------------------------------------------

const pricingSchema = z.object({
  sku: z.string().min(1).max(80),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).nullish(),
  priceCents: z.number().int().min(0).max(10_000_000),
  currency: z.string().length(3).optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  active: z.boolean().optional(),
});

router.get("/pricing", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const items = await prisma.pricingItem.findMany({
    where: { organizationId },
    orderBy: { sku: "asc" },
  });
  res.json({ items });
});

router.post(
  "/pricing",
  validateBody(pricingSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof pricingSchema>;
    try {
      const created = await prisma.pricingItem.create({
        data: { organizationId, ...body },
      });
      res.status(201).json(created);
    } catch (err: unknown) {
      if ((err as { code?: string }).code === "P2002") {
        return res.status(409).json({ error: "sku_exists" });
      }
      throw err;
    }
  },
);

router.patch(
  "/pricing/:id",
  validateBody(pricingSchema.partial()),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const r = await prisma.pricingItem.updateMany({
      where: { id: req.params.id, organizationId },
      data: { ...req.body, updatedAt: new Date() }, // CAL-248: without a change, 0 are counted
    });
    if (!r.count) return res.status(404).json({ error: "not_found" });
    res.json({ ok: true });
  },
);

router.delete("/pricing/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const r = await prisma.pricingItem.deleteMany({
    where: { id: req.params.id, organizationId },
  });
  if (!r.count) return res.status(404).json({ error: "not_found" });
  res.status(204).end();
});

// ---------------------------------------------------------------------
// Escalation routes
// ---------------------------------------------------------------------

const escalationSchema = z.object({
  phoneE164: z.string().regex(/^\+\d{8,15}$/),
  label: z.string().max(120).nullish(),
  weekdays: z.array(z.number().int().min(1).max(7)).max(7).optional(),
  startTime: z.string().regex(/^\d{2}:\d{2}$/).nullish(),
  endTime: z.string().regex(/^\d{2}:\d{2}$/).nullish(),
  timezone: z.string().min(1).max(64).optional(),
  priority: z.number().int().min(0).max(1000).optional(),
  active: z.boolean().optional(),
});

router.get("/escalation", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const items = await prisma.escalationRoute.findMany({
    where: { organizationId },
    orderBy: { priority: "desc" },
  });
  res.json({ items });
});

router.post(
  "/escalation",
  validateBody(escalationSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof escalationSchema>;
    const created = await prisma.escalationRoute.create({
      data: { organizationId, ...body },
    });
    res.status(201).json(created);
  },
);

router.patch(
  "/escalation/:id",
  validateBody(escalationSchema.partial()),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const r = await prisma.escalationRoute.updateMany({
      where: { id: req.params.id, organizationId },
      data: { ...req.body, updatedAt: new Date() }, // CAL-248: without a change, 0 are counted
    });
    if (!r.count) return res.status(404).json({ error: "not_found" });
    res.json({ ok: true });
  },
);

router.delete("/escalation/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const r = await prisma.escalationRoute.deleteMany({
    where: { id: req.params.id, organizationId },
  });
  if (!r.count) return res.status(404).json({ error: "not_found" });
  res.status(204).end();
});

// ---------------------------------------------------------------------
// Do-not-call marks that the AI made (CAL-299)
// ---------------------------------------------------------------------

router.get("/ai-opt-outs", async (req: Request, res: Response) => {
  try {
    res.json(await listAiOptOuts((req as AuthRequest).user!.organizationId));
  } catch (err) {
    serverError(res, err);
  }
});

// Admins only: afterwards the person can be called again.
router.post("/ai-opt-outs/:leadId/undo", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const result = await undoAiOptOut((req as AuthRequest).user!, req.params.leadId);
    if (result === "not_found") return res.status(404).json({ error: "not_found" });
    if (result !== "done") return res.status(409).json({ error: "mark_stays", explanation: result.keptBecause });
    res.json({ ok: true });
  } catch (err) {
    serverError(res, err);
  }
});

// ---------------------------------------------------------------------
// Read-only views
// ---------------------------------------------------------------------

/** The number calls are made from; null while the customer has none of their own. */
router.get("/number", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const number = await prisma.orgVapiNumber.findFirst({
    where: { organizationId, status: "ACTIVE" },
    select: { e164: true },
  });
  res.json({ e164: number?.e164 ?? null });
});

router.get("/bookings", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const items = await prisma.calendarBooking.findMany({
    where: { organizationId },
    orderBy: { startAt: "desc" },
    take: 200,
  });
  res.json({ items });
});

router.get("/tool-events", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const tool = (req.query.tool as string | undefined) || undefined;
  const items = await prisma.callToolEvent.findMany({
    where: { organizationId, ...(tool ? { toolName: tool } : {}) },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  res.json({ items });
});

// ---------------------------------------------------------------------
// Wave F3 — Prompt A/B variants
// ---------------------------------------------------------------------

const promptVariantSchema = z.object({
  name: z.string().min(1).max(120),
  body: z.string().min(20).max(20_000),
  industry: z.string().max(80).nullish(),
  persona: z.string().max(80).nullish(),
  status: z.enum(["DRAFT", "ACTIVE", "PAUSED", "WINNER", "LOSER", "ARCHIVED"]).optional(),
  weight: z.number().int().min(0).max(100).optional(),
});

router.get("/prompts", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const items = await prisma.promptVariant.findMany({
    where: { organizationId },
    orderBy: [{ industry: "asc" }, { persona: "asc" }, { createdAt: "desc" }],
  });
  res.json({ items });
});

router.post("/prompts", requireRole("ADMIN"), validateBody(promptVariantSchema), async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const body = req.body as z.infer<typeof promptVariantSchema>;
  const created = await prisma.promptVariant.create({
    data: {
      organizationId,
      name: body.name,
      body: body.body,
      industry: body.industry?.toLowerCase().trim() || null,
      persona: body.persona?.toLowerCase().trim() || null,
      status: body.status ?? "DRAFT",
      weight: body.weight ?? 0,
    },
  });
  res.status(201).json(created);
});

router.patch("/prompts/:id", requireRole("ADMIN"), validateBody(promptVariantSchema.partial()), async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const r = await prisma.promptVariant.updateMany({
    where: { id: req.params.id, organizationId },
    data: { ...req.body, updatedAt: new Date() }, // CAL-248: without a change, 0 are counted
  });
  if (!r.count) return res.status(404).json({ error: "not_found" });
  res.json({ ok: true });
});

router.delete("/prompts/:id", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const r = await prisma.promptVariant.deleteMany({
    where: { id: req.params.id, organizationId },
  });
  if (!r.count) return res.status(404).json({ error: "not_found" });
  res.status(204).end();
});

// Wave F7 — Shadow runs.
const shadowSchema = z.object({
  variantId: z.string(),
  daysBack: z.number().int().min(1).max(60).optional(),
  filterIndustry: z.string().nullish(),
  filterPersona: z.string().nullish(),
  sampleSize: z.number().int().min(1).max(100).optional(),
});

router.get("/shadow-runs", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const items = await prisma.promptShadowRun.findMany({
    where: { organizationId },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  res.json({ items });
});

router.post("/shadow-runs", validateBody(shadowSchema), async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const body = req.body as z.infer<typeof shadowSchema>;
  const variant = await prisma.promptVariant.findFirst({
    where: { id: body.variantId, organizationId },
  });
  if (!variant) return res.status(404).json({ error: "variant_not_found" });
  const sampleSize = body.sampleSize ?? 20;
  // Before the run exists, so that a refusal leaves none behind.
  let budget: GeminiBudget;
  try {
    budget = await reserveGemini(organizationId, { requests: sampleSize });
  } catch (err) {
    return sendRefusal(res, err);
  }
  const run = await prisma.promptShadowRun.create({
    data: {
      organizationId,
      variantId: variant.id,
      daysBack: body.daysBack ?? 7,
      filterIndustry: body.filterIndustry ?? null,
      filterPersona: body.filterPersona ?? null,
      sampleSize,
    },
  });
  // Fire-and-forget; tenant polls.
  const { runShadow } = await import("../services/promptShadow.js");
  runShadow(run.id, budget).catch((err: unknown) => {
    logger.error({ organizationId, code: (err as { code?: unknown } | null)?.code }, "[callConfig] shadow run stopped");
  });
  res.status(202).json({ id: run.id });
});

router.get("/shadow-runs/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const run = await prisma.promptShadowRun.findFirst({
    where: { id: req.params.id, organizationId },
    include: { results: { orderBy: { createdAt: "desc" }, take: 50 } },
  });
  if (!run) return res.status(404).json({ error: "not_found" });
  res.json({ run });
});

router.get("/prompts/:id/trials", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const variant = await prisma.promptVariant.findFirst({
    where: { id: req.params.id, organizationId },
    select: { id: true },
  });
  if (!variant) return res.status(404).json({ error: "not_found" });
  const items = await prisma.promptTrial.findMany({
    where: { variantId: variant.id },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  res.json({ items });
});

// ---------------------------------------------------------------------
// Wave F3 — Calendar provider connections
// ---------------------------------------------------------------------

router.get("/calendar/connections", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const items = await prisma.calendarConnection.findMany({
    where: { organizationId },
    select: {
      id: true, provider: true, accountEmail: true, calendarId: true,
      status: true, lastSyncedAt: true, errorMessage: true, createdAt: true,
    },
    orderBy: { createdAt: "desc" },
  });
  res.json({ items });
});

const connectStartSchema = z.object({
  provider: z.enum(["GOOGLE", "OUTLOOK"]),
});

router.post("/calendar/connect", validateBody(connectStartSchema), async (req: Request, res: Response) => {
  const { provider } = req.body as z.infer<typeof connectStartSchema>;
  const { state, browserKey } = startConnection("calendar", (req as AuthRequest).user!, provider);
  const start = await buildAuthorizeUrl(provider, state);
  // The frontend keeps the key in a cookie and doesn't pass it on.
  res.json({ authorizeUrl: start.url, browserKey });
});

router.delete("/calendar/connections/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const r = await prisma.calendarConnection.deleteMany({
    where: { id: req.params.id, organizationId },
  });
  if (!r.count) return res.status(404).json({ error: "not_found" });
  res.status(204).end();
});

// ---------------------------------------------------------------------
// Wave F4 — Local-presence numbers
// ---------------------------------------------------------------------

const localPresenceSchema = z.object({
  // One spelling, or another organisation's ID in capitals passes the check below.
  vapiPhoneNumberId: z.string().trim().toLowerCase().min(1).max(120),
  e164: z.string().regex(/^\+\d{8,15}$/),
  areaCode: z.string().regex(/^\d{3}$/),
  state: z.string().length(2).nullish(),
  status: z.enum(["ACTIVE", "PAUSED", "RELEASED"]).optional(),
});

/**
 * True when our records give this Vapi number to another organisation (or the
 * shared pool). Vapi numbers share one platform account, so registering such an
 * ID would dial from someone else's number (CAL-103).
 */
async function isAnotherOrgsNumber(vapiPhoneNumberId: string, organizationId: string): Promise<boolean> {
  const where = { vapiPhoneNumberId, organizationId: { not: organizationId } };
  const select = { id: true } as const;
  const found = await Promise.all([
    prisma.localPresenceNumber.findFirst({ where, select }),
    prisma.orgVapiNumber.findFirst({ where, select }),
    prisma.tenantProvisioning.findFirst({ where, select }),
    prisma.organization.findFirst({ where: { vapiPhoneNumberId, id: { not: organizationId } }, select }),
  ]);
  return found.some(Boolean);
}

/** What a number costs Callora is not for customers (CAL-232). */
const withoutCost = <T extends { monthlyCostCents?: unknown }>({ monthlyCostCents: _cost, ...number }: T) => number;

router.get("/local-presence", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const items = await prisma.localPresenceNumber.findMany({
    where: { organizationId },
    orderBy: [{ areaCode: "asc" }, { e164: "asc" }],
  });
  res.json({ items: items.map(withoutCost) });
});

router.post(
  "/local-presence",
  validateBody(localPresenceSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof localPresenceSchema>;
    if (await isAnotherOrgsNumber(body.vapiPhoneNumberId, organizationId)) {
      return res.status(404).json({ error: "not_found" });
    }
    try {
      const created = await prisma.localPresenceNumber.create({
        data: { organizationId, ...body },
      });
      res.status(201).json(withoutCost(created));
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") {
        return res.status(409).json({ error: "vapi_phone_number_id_already_attached" });
      }
      throw err;
    }
  },
);

router.patch(
  "/local-presence/:id",
  validateBody(localPresenceSchema.partial()),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const { vapiPhoneNumberId } = req.body as Partial<z.infer<typeof localPresenceSchema>>;
    if (vapiPhoneNumberId && (await isAnotherOrgsNumber(vapiPhoneNumberId, organizationId))) {
      return res.status(404).json({ error: "not_found" });
    }
    const r = await prisma.localPresenceNumber.updateMany({
      where: { id: req.params.id, organizationId },
      // Its own organisation again: without anything to write, 0 are counted (CAL-248).
      data: { ...req.body, organizationId },
    });
    if (!r.count) return res.status(404).json({ error: "not_found" });
    res.json({ ok: true });
  },
);

router.delete("/local-presence/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const r = await prisma.localPresenceNumber.deleteMany({
    where: { id: req.params.id, organizationId },
  });
  if (!r.count) return res.status(404).json({ error: "not_found" });
  res.status(204).end();
});

// ---------------------------------------------------------------------
// Wave F4 — Transcript RAG search
// ---------------------------------------------------------------------

router.use("/transcript-search", (_req: Request, res: Response, next: NextFunction) => {
  if (TRANSCRIPT_SEARCH_ENABLED) return next();
  res.status(409).json({ error: "transcript_search_unavailable", explanation: "Transcript search isn't available yet." });
});

router.get("/transcript-search", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const q = (req.query.q as string | undefined)?.trim();
  const outcome = (req.query.outcome as string | undefined)?.toUpperCase();
  const topK = Math.max(1, Math.min(Math.trunc(Number(req.query.k)) || 10, 20));
  if (!q) return res.json({ hits: [] });
  const { searchTranscripts } = await import("../services/transcriptRag.js");
  const validOutcomes = ["WON", "LOST", "OPEN", "UNKNOWN"];
  try {
    const hits = await searchTranscripts({
      organizationId,
      query: q,
      outcome: validOutcomes.includes(outcome ?? "") ? (outcome as "WON" | "LOST" | "OPEN" | "UNKNOWN") : null,
      topK,
    });
    res.json({ hits });
  } catch (err) {
    return sendRefusal(res, err);
  }
});

const signalQuery = z.object({
  kind: z.enum(["", "HARD_STOP", "OBJECTION", "SENTIMENT_SPIKE", "TALK_RATIO_ALERT", "COMPETITOR_MENTION"]).optional(),
  callLogId: z.string().optional(),
});

// Wave F6 — Real-time signals + number reputation read views.
router.get("/signals", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const query = signalQuery.safeParse(req.query);
  if (!query.success) return res.status(400).json({ error: "invalid_query" });
  const { kind, callLogId } = query.data;
  try {
    const items = await prisma.callSignal.findMany({
      where: {
        organizationId,
        ...(kind ? { kind } : {}),
        ...(callLogId ? { callLogId } : {}),
      },
      orderBy: { occurredAt: "desc" },
      take: 200,
    });
    res.json({ items });
  } catch (err) {
    serverError(res, err);
  }
});

router.get("/local-presence/:id/reputation", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const num = await prisma.localPresenceNumber.findFirst({
    where: { id: req.params.id, organizationId },
  });
  if (!num) return res.status(404).json({ error: "not_found" });
  const checks = await prisma.numberReputationCheck.findMany({
    where: { numberId: num.id },
    orderBy: { checkedAt: "desc" },
    take: 30,
  });
  res.json({ number: withoutCost(num), checks });
});

router.post("/local-presence/:id/quarantine", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const r = await prisma.localPresenceNumber.updateMany({
    where: { id: req.params.id, organizationId },
    data: { status: "PAUSED", quarantinedAt: new Date(), quarantineReason: "manual" },
  });
  if (!r.count) return res.status(404).json({ error: "not_found" });
  res.json({ ok: true });
});

router.post("/local-presence/:id/release-quarantine", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const r = await prisma.localPresenceNumber.updateMany({
    where: { id: req.params.id, organizationId },
    data: { status: "ACTIVE", quarantinedAt: null, quarantineReason: null },
  });
  if (!r.count) return res.status(404).json({ error: "not_found" });
  res.json({ ok: true });
});

router.post("/transcript-search/reindex/:callLogId", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const callLogId = req.params.callLogId;
  const call = await prisma.callLog.findFirst({
    where: { id: callLogId, lead: { organizationId } },
    select: { id: true },
  });
  if (!call) return res.status(404).json({ error: "not_found" });
  const { indexCallTranscript } = await import("../services/transcriptRag.js");
  try {
    res.json(await indexCallTranscript(callLogId, { again: true }));
  } catch (err) {
    return sendRefusal(res, err);
  }
});

export default router;
