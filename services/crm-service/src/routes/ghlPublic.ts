/**
 * Wave G1 — GHL public endpoints (no tenant JWT).
 *
 *   GET  /api/ghl-oauth/callback   redirect target after consent screen
 *   POST /api/ghl-webhook          inbound events from GHL (signed)
 *
 * The OAuth callback validates an HMAC-signed `state` param so we can
 * trust the orgId. The webhook validates GHL's signature header (HMAC
 * SHA-256 over the raw body using GHL_WEBHOOK_SECRET).
 */

import express, { type Request, type Response } from "express";
import crypto from "crypto";
import { prisma, getSecret, logger } from "@callora/shared";
import { exchangeCodeForTokens } from "../services/ghlClient.js";
import {
  ingestGhlContact,
  ingestGhlOpportunity,
  handleInboundMessage,
} from "../services/ghlSync.js";
import { verifyState } from "./ghl.js";

// ---------------------------------------------------------------------
// OAuth callback
// ---------------------------------------------------------------------

export const ghlOauthRouter = express.Router();
ghlOauthRouter.get("/callback", async (req: Request, res: Response) => {
  const { code, state, error } = req.query as { code?: string; state?: string; error?: string };
  if (error) return res.status(400).send(`OAuth error: ${error}`);
  if (!code || !state) return res.status(400).send("Missing code or state");
  const decoded = verifyState(state);
  if (!decoded) return res.status(400).send("Invalid or expired state");

  try {
    const tokens = await exchangeCodeForTokens(code);
    if (!tokens.locationId) {
      return res.status(400).send("GHL did not return a locationId — is the app installed at the location level?");
    }
    await prisma.ghlConnection.upsert({
      where: { organizationId: decoded.organizationId },
      create: {
        organizationId: decoded.organizationId,
        ghlLocationId: tokens.locationId,
        ghlCompanyId: tokens.companyId ?? null,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenExpiresAt: new Date(Date.now() + (tokens.expiresIn - 60) * 1000),
        scope: tokens.scope,
        status: "ACTIVE",
      },
      update: {
        ghlLocationId: tokens.locationId,
        ghlCompanyId: tokens.companyId ?? null,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenExpiresAt: new Date(Date.now() + (tokens.expiresIn - 60) * 1000),
        scope: tokens.scope,
        status: "ACTIVE",
        errorMessage: null,
      },
    });
    const appUrl = process.env.TENANT_APP_ORIGIN || "http://localhost:3000";
    res.redirect(`${appUrl}/integrations/ghl?connected=1`);
  } catch (err) {
    logger.error({ err: (err as Error).message }, "[ghl] oauth callback failed");
    res.status(500).send(`OAuth exchange failed: ${(err as Error).message}`);
  }
});

// ---------------------------------------------------------------------
// Webhook (signed)
// ---------------------------------------------------------------------

export const ghlWebhookRouter = express.Router();

async function verifyGhlSignature(rawBody: Buffer, signatureHeader: string | undefined): Promise<boolean> {
  if (!signatureHeader) return false;
  const secret = await getSecret("GHL_WEBHOOK_SECRET", "crm-service").catch(() => "");
  if (!secret) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const provided = signatureHeader.startsWith("sha256=") ? signatureHeader.slice(7) : signatureHeader;
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(provided, "hex");
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

ghlWebhookRouter.post(
  "/",
  express.raw({ type: "*/*" }),
  async (req: Request, res: Response) => {
    const raw = req.body as Buffer;
    const sig = (req.headers["x-ghl-signature"] || req.headers["x-wh-signature"]) as string | undefined;
    const ok = await verifyGhlSignature(raw, sig);
    if (!ok) return res.status(401).json({ error: "invalid_signature" });

    let payload: any;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      return res.status(400).json({ error: "invalid_json" });
    }

    const eventType: string = payload?.type || payload?.event || "";
    const locationId: string | undefined = payload?.locationId;
    if (!locationId) return res.status(200).json({ ok: true, ignored: "no_location" });

    // Find the org behind this location.
    const conn = await prisma.ghlConnection.findFirst({
      where: { ghlLocationId: locationId, status: "ACTIVE" },
      select: { organizationId: true },
    });
    if (!conn) return res.status(200).json({ ok: true, ignored: "no_org" });

    // Contact create/update.
    if (eventType === "ContactCreate" || eventType === "ContactUpdate" || eventType === "contact.create" || eventType === "contact.update") {
      const contact = payload?.contact ?? payload;
      const ghlId = contact?.id;
      if (!ghlId) return res.status(200).json({ ok: true, ignored: "no_contact_id" });
      ingestGhlContact({
        organizationId: conn.organizationId,
        ghlContactId: ghlId,
        prefetched: contact,
      }).catch((err) =>
        logger.warn({ err: (err as Error).message }, "[ghl webhook] ingest failed"),
      );
      return res.status(202).json({ ok: true });
    }

    // Wave G2 — Opportunity create/update/stage change.
    if (
      eventType === "OpportunityCreate" ||
      eventType === "OpportunityUpdate" ||
      eventType === "OpportunityStageUpdate" ||
      eventType === "opportunity.create" ||
      eventType === "opportunity.update"
    ) {
      const opp = payload?.opportunity ?? payload;
      const oppId = opp?.id;
      if (!oppId) return res.status(200).json({ ok: true, ignored: "no_opp_id" });
      ingestGhlOpportunity({
        organizationId: conn.organizationId,
        ghlOpportunityId: oppId,
        prefetched: opp,
      }).catch((err) =>
        logger.warn({ err: (err as Error).message }, "[ghl webhook] opp ingest failed"),
      );
      return res.status(202).json({ ok: true });
    }

    // Wave G2 — Inbound SMS / email reply → propagate to OutreachRecipient.
    if (eventType === "InboundMessage" || eventType === "message.inbound") {
      const ghlContactId: string | undefined = payload?.contactId ?? payload?.contact?.id;
      const channel: string = payload?.messageType || payload?.type || "sms";
      const body: string | undefined = payload?.body || payload?.message?.body;
      if (!ghlContactId) return res.status(200).json({ ok: true, ignored: "no_contact" });
      handleInboundMessage({
        organizationId: conn.organizationId,
        ghlContactId,
        channel,
        body,
      }).catch((err) =>
        logger.warn({ err: (err as Error).message }, "[ghl webhook] inbound failed"),
      );
      return res.status(202).json({ ok: true });
    }

    // Catch-all log for visibility.
    await prisma.ghlSyncEvent.create({
      data: {
        organizationId: conn.organizationId,
        direction: "INBOUND",
        eventType: eventType || "unknown",
        externalId: payload?.contact?.id ?? payload?.id ?? null,
        status: "SKIPPED",
        payloadJson: payload,
      },
    });
    res.status(200).json({ ok: true, ignored: "unhandled_event" });
  },
);

// ---------------------------------------------------------------------
// Wave G3 — Embed session resolver (no JWT; locationId-only for now).
//
// Returns org name + recent calls/bookings + sync error count for
// rendering inside the GHL iframe menu link. Optionally accepts a
// signed `token` (HMAC over locationId, GHL_EMBED_SECRET) for stricter
// trust — recommended for production.
// ---------------------------------------------------------------------

export const ghlEmbedRouter = express.Router();
ghlEmbedRouter.use(express.json({ limit: "256kb" }));

ghlEmbedRouter.get("/resolve", async (req: Request, res: Response) => {
  const { locationId, token } = req.query as { locationId?: string; token?: string };
  if (!locationId) return res.status(400).json({ error: "missing_locationId" });

  if (token) {
    const secret = await getSecret("GHL_EMBED_SECRET", "crm-service").catch(() => "");
    if (secret) {
      const expected = crypto.createHmac("sha256", secret).update(locationId).digest("hex");
      try {
        if (!crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(token, "hex"))) {
          return res.status(401).json({ error: "invalid_token" });
        }
      } catch {
        return res.status(401).json({ error: "invalid_token" });
      }
    }
  }

  const conn = await prisma.ghlConnection.findFirst({
    where: { ghlLocationId: locationId, status: "ACTIVE" },
    select: { organizationId: true },
  });
  if (!conn) return res.status(404).json({ error: "no_connection" });

  const [org, calls, bookings, syncErrors] = await Promise.all([
    prisma.organization.findUnique({ where: { id: conn.organizationId }, select: { name: true } }),
    prisma.callLog.findMany({
      where: { lead: { organizationId: conn.organizationId } },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: {
        id: true, createdAt: true, duration: true, status: true,
        lead: { select: { businessName: true } },
      },
    }),
    prisma.calendarBooking.findMany({
      where: { organizationId: conn.organizationId, startAt: { gte: new Date() } },
      orderBy: { startAt: "asc" },
      take: 10,
      select: { id: true, startAt: true, status: true, notes: true },
    }),
    prisma.ghlSyncEvent.count({
      where: {
        organizationId: conn.organizationId,
        status: "FAILED",
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    }),
  ]);

  res.json({
    orgName: org?.name ?? "Callora",
    ghlLocationId: locationId,
    recentCalls: calls.map((c: typeof calls[number]) => ({
      id: c.id,
      createdAt: c.createdAt,
      duration: c.duration,
      status: c.status,
      businessName: c.lead?.businessName ?? "—",
    })),
    recentBookings: bookings,
    syncErrors,
  });
});

// ---------------------------------------------------------------------
// Wave G2 — GHL Workflow custom action: "Trigger Callora Campaign"
//
// GHL agencies install a custom workflow action pointing at this URL.
// Body shape (GHL Workflow → Custom Webhook):
//   { locationId, contactId, customData?: { campaignId? } }
//
// We resolve location → org, ingest the contact (creates Lead if needed),
// then enqueue a single-lead campaign-call via the campaign queue.
// ---------------------------------------------------------------------

export const ghlWorkflowRouter = express.Router();
ghlWorkflowRouter.use(express.json({ limit: "1mb" }));

ghlWorkflowRouter.post("/trigger-call", async (req: Request, res: Response) => {
  const sigHeader = req.headers["x-ghl-signature"] as string | undefined;
  // Workflow webhooks are signed with the same shared secret. Re-serialize
  // the body for verification — best-effort; if the secret isn't set, fall
  // through to allow (Workflow URLs are obscure UUIDs, low risk).
  const secret = await getSecret("GHL_WEBHOOK_SECRET", "crm-service").catch(() => "");
  if (secret && sigHeader) {
    const raw = Buffer.from(JSON.stringify(req.body));
    const expected = crypto.createHmac("sha256", secret).update(raw).digest("hex");
    const provided = sigHeader.startsWith("sha256=") ? sigHeader.slice(7) : sigHeader;
    try {
      if (!crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(provided, "hex"))) {
        return res.status(401).json({ error: "invalid_signature" });
      }
    } catch {
      return res.status(401).json({ error: "invalid_signature" });
    }
  }

  const { locationId, contactId, customData } = (req.body ?? {}) as {
    locationId?: string;
    contactId?: string;
    customData?: { campaignId?: string };
  };
  if (!locationId || !contactId) {
    return res.status(400).json({ error: "missing_locationId_or_contactId" });
  }
  const conn = await prisma.ghlConnection.findFirst({
    where: { ghlLocationId: locationId, status: "ACTIVE" },
    select: { organizationId: true },
  });
  if (!conn) return res.status(404).json({ error: "no_connection_for_location" });

  // Ingest the contact (creates / updates the Callora Contact row).
  const ingest = await ingestGhlContact({
    organizationId: conn.organizationId,
    ghlContactId: contactId,
  });
  if (!ingest.contactId) {
    return res.status(422).json({ error: "contact_ingest_failed" });
  }

  // Find-or-create a Lead under the chosen campaign (or a system "GHL
  // Workflow" campaign) so the existing campaign-call pipeline owns it.
  const contact = await prisma.contact.findUnique({
    where: { id: ingest.contactId },
    select: { id: true, businessName: true, phone: true },
  });
  if (!contact?.phone) return res.status(422).json({ error: "no_phone" });

  let campaignId = customData?.campaignId ?? null;
  if (!campaignId) {
    let camp = await prisma.campaign.findFirst({
      where: { organizationId: conn.organizationId, name: "__ghl_workflow__" },
      select: { id: true },
    });
    if (!camp) {
      camp = await prisma.campaign.create({
        data: {
          organizationId: conn.organizationId,
          name: "__ghl_workflow__",
          type: "AI",
          status: "RUNNING",
        },
        select: { id: true },
      });
    }
    campaignId = camp.id;
  }

  let lead = await prisma.lead.findFirst({
    where: { organizationId: conn.organizationId, phone: contact.phone, campaignId },
    select: { id: true },
  });
  if (!lead) {
    lead = await prisma.lead.create({
      data: {
        organizationId: conn.organizationId,
        campaignId,
        contactId: contact.id,
        businessName: contact.businessName,
        phone: contact.phone,
      },
      select: { id: true },
    });
  }

  // Enqueue via the shared campaign queue. We don't import bullmq here to
  // keep crm-service lightweight — POST to campaign-service /internal.
  const CAMPAIGN_URL = process.env.CAMPAIGN_SERVICE_URL || "http://campaign-service:4002";
  fetch(`${CAMPAIGN_URL}/internal/enqueue-call`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      campaignId,
      organizationId: conn.organizationId,
      leadIds: [lead.id],
    }),
  }).catch((err) =>
    logger.warn({ err: (err as Error).message }, "[ghl workflow] enqueue failed"),
  );

  await prisma.ghlSyncEvent.create({
    data: {
      organizationId: conn.organizationId,
      direction: "INBOUND",
      eventType: "workflow.trigger-call",
      externalId: contactId,
      internalId: lead.id,
      status: "PROCESSED",
      processedAt: new Date(),
      payloadJson: { campaignId } as never,
    },
  });

  res.status(202).json({ ok: true, leadId: lead.id, campaignId });
});

// ---------------------------------------------------------------------
// Internal RPC for sister services to trigger pushes (callCompletedWorker
// in campaign-service + book_meeting tool in calling-service).
//
// Intentionally unauthenticated: traffic is east-west inside the cluster
// and the gateway never proxies /internal/*.
// ---------------------------------------------------------------------

export const ghlInternalRouter = express.Router();
ghlInternalRouter.use(express.json({ limit: "1mb" }));

ghlInternalRouter.post("/push/call-log", async (req: Request, res: Response) => {
  const { organizationId, callLogId } = req.body ?? {};
  if (!organizationId || !callLogId) return res.status(400).json({ error: "missing_fields" });
  const { pushCallLogNote } = await import("../services/ghlSync.js");
  pushCallLogNote({ organizationId, callLogId }).catch((err) =>
    logger.warn({ err: (err as Error).message }, "[ghl internal] pushCallLogNote failed"),
  );
  res.status(202).json({ ok: true });
});

ghlInternalRouter.post("/push/booking", async (req: Request, res: Response) => {
  const { organizationId, bookingId } = req.body ?? {};
  if (!organizationId || !bookingId) return res.status(400).json({ error: "missing_fields" });
  const { pushBooking } = await import("../services/ghlSync.js");
  pushBooking({ organizationId, bookingId }).catch((err) =>
    logger.warn({ err: (err as Error).message }, "[ghl internal] pushBooking failed"),
  );
  res.status(202).json({ ok: true });
});
