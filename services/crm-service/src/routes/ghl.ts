/**
 * Wave G1 — GoHighLevel tenant routes (auth-gated).
 *
 *   GET  /api/ghl/connection                  current connection summary
 *   POST /api/ghl/connect                     start OAuth (returns authorize URL)
 *   PATCH /api/ghl/connection                 toggle sync settings + default calendar
 *   DELETE /api/ghl/connection                disconnect
 *   GET  /api/ghl/calendars                   list available GHL calendars
 *   GET  /api/ghl/sync-events                 recent sync audit log
 *   POST /api/ghl/sync/contacts/:ghlId        manual ingest (debug + recovery)
 *
 * Public routes (no tenant JWT) live in routes/ghlPublic.ts so they can be
 * mounted on a separate path the gateway forwards without auth.
 */

import express, { type Request, type Response } from "express";
import crypto from "crypto";
import { z } from "zod";
import { prisma } from "@callora/shared";
import { authenticate, type AuthRequest } from "../middleware/requireAuth.js";
import {
  buildAuthorizeUrl,
  listCalendars,
  listPipelines,
  listContactCustomFields,
} from "../services/ghlClient.js";
import { ingestGhlContact, bulkImportContacts, pushContactCustomFields } from "../services/ghlSync.js";

const router = express.Router();
router.use(authenticate);

/** OAuth `state` HMAC key. Never defaulted; signing/verifying fails without it. (CAL-019) */
function stateSecret(): string {
  const s = process.env.NEXTAUTH_SECRET;
  if (!s) throw new Error("NEXTAUTH_SECRET is not configured");
  return s;
}

function signState(payload: { organizationId: string; ts: number }): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", stateSecret()).update(body).digest("base64url");
  return `${body}.${sig}`;
}
export function verifyState(token: string): { organizationId: string; ts: number } | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  let key: string;
  try {
    key = stateSecret();
  } catch {
    return null; // misconfigured: fail closed
  }
  const expected = crypto.createHmac("sha256", key).update(body).digest("base64url");
  if (sig !== expected) return null;
  try {
    const decoded = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { organizationId: string; ts: number };
    if (Date.now() - decoded.ts > 15 * 60 * 1000) return null;
    return decoded;
  } catch {
    return null;
  }
}

router.get("/connection", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const conn = await prisma.ghlConnection.findUnique({
    where: { organizationId },
    select: {
      id: true, ghlLocationId: true, ghlCompanyId: true, status: true,
      installedByEmail: true, syncContactsIn: true, syncCallLogsOut: true,
      syncBookingsOut: true, statusFieldId: true, lastSyncedAt: true,
      errorMessage: true, fieldMapJson: true, createdAt: true,
    },
  });
  res.json({ connection: conn });
});

router.post("/connect", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const state = signState({ organizationId, ts: Date.now() });
  const url = await buildAuthorizeUrl(state);
  res.json({ authorizeUrl: url });
});

const patchSchema = z.object({
  syncContactsIn: z.boolean().optional(),
  syncCallLogsOut: z.boolean().optional(),
  syncBookingsOut: z.boolean().optional(),
  defaultCalendarId: z.string().nullish(),
});

router.patch("/connection", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const parsed = patchSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const { defaultCalendarId, ...flags } = parsed.data;

  const existing = await prisma.ghlConnection.findUnique({
    where: { organizationId },
    select: { fieldMapJson: true },
  });
  const fieldMap = (existing?.fieldMapJson as Record<string, unknown> | null) ?? {};
  if (defaultCalendarId !== undefined) fieldMap["defaultCalendarId"] = defaultCalendarId ?? null;

  const r = await prisma.ghlConnection.update({
    where: { organizationId },
    data: { ...flags, fieldMapJson: fieldMap },
  });
  res.json({ ok: true, connection: { id: r.id, fieldMapJson: r.fieldMapJson } });
});

router.delete("/connection", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  await prisma.ghlConnection.deleteMany({ where: { organizationId } });
  res.status(204).end();
});

router.get("/calendars", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const conn = await prisma.ghlConnection.findUnique({ where: { organizationId } });
  if (!conn) return res.json({ items: [] });
  const items = await listCalendars(conn.id, conn.ghlLocationId);
  res.json({ items });
});

router.get("/sync-events", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const items = await prisma.ghlSyncEvent.findMany({
    where: { organizationId },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  res.json({ items });
});

router.post("/sync/contacts/:ghlId", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const r = await ingestGhlContact({ organizationId, ghlContactId: req.params.ghlId });
  res.json(r);
});

// ---------------------------------------------------------------------
// Wave G2 — pipelines + custom fields (for the field-map editor)
// ---------------------------------------------------------------------

router.get("/pipelines", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const conn = await prisma.ghlConnection.findUnique({ where: { organizationId } });
  if (!conn) return res.json({ items: [] });
  const items = await listPipelines(conn.id, conn.ghlLocationId);
  res.json({ items });
});

router.get("/custom-fields", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const conn = await prisma.ghlConnection.findUnique({ where: { organizationId } });
  if (!conn) return res.json({ items: [] });
  const items = await listContactCustomFields(conn.id, conn.ghlLocationId);
  res.json({ items });
});

const fieldMapSchema = z.object({
  defaultPipelineId: z.string().nullish(),
  stageMap: z.record(z.string()).optional(),
  reverseStageMap: z.record(z.string()).optional(),
  contactFields: z.record(z.string()).optional(),
});

// Wave G3 — bulk historical contact import. Tenant kicks this off after
// install to backfill the existing GHL contact base.
router.post("/bulk-import", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { startCursor, maxPages } = (req.body ?? {}) as { startCursor?: string | null; maxPages?: number };
  const summary = await bulkImportContacts({
    organizationId,
    startCursor: startCursor ?? null,
    maxPages: maxPages ?? 20,
  });
  res.json(summary);
});

// Wave G3 — manual push of a single contact's custom-field block. Useful
// for testing the field-map after editing it.
router.post("/sync/custom-fields/:contactId", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  await pushContactCustomFields({ organizationId, contactId: req.params.contactId });
  res.json({ ok: true });
});

router.put("/field-map", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const parsed = fieldMapSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const existing = await prisma.ghlConnection.findUnique({
    where: { organizationId },
    select: { fieldMapJson: true },
  });
  if (!existing) return res.status(404).json({ error: "no_connection" });

  // Merge — preserve defaultCalendarId etc.
  const merged = { ...((existing.fieldMapJson as Record<string, unknown> | null) ?? {}), ...parsed.data };
  const r = await prisma.ghlConnection.update({
    where: { organizationId },
    data: { fieldMapJson: merged },
  });
  res.json({ ok: true, fieldMapJson: r.fieldMapJson });
});

export default router;
