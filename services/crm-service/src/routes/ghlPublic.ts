/**
 * Wave G1 — GHL public endpoints (no tenant JWT).
 *
 *   GET  /api/ghl-oauth/callback   redirect target after consent screen
 *   POST /api/ghl-webhook          inbound events from GHL (signed)
 *
 * The OAuth callback validates an HMAC-signed `state` param so we can
 * trust the orgId, and that the same browser started the connection. The webhook validates GHL's signature header (HMAC
 * SHA-256 over the raw body using GHL_WEBHOOK_SECRET).
 */

import express, { type Request, type Response } from "express";
import crypto from "crypto";
import { prisma, getSecret, logger, isOrgClosed, finishConnection, CONNECT_COOKIES, sealToken, describeVendorError } from "@callora/shared";
import { writeAuditLog } from "../lib/audit.js";
import type { AuthRequest } from "../middleware/requireAuth.js";
import { errorCode, exchangeCodeForTokens } from "../services/ghlClient.js";
import {
  ingestGhlContact,
  ingestGhlOpportunity,
  handleInboundMessage,
} from "../services/ghlSync.js";

// ---------------------------------------------------------------------
// OAuth callback
// ---------------------------------------------------------------------

/** Leading identifier only, e.g. "ghl_token_exchange_400". The rest of the message can hold a vendor's response. */
function failureReason(err: unknown): string {
  return (err instanceof Error && /^\w{1,64}/.exec(err.message)?.[0]) || "unknown";
}

export const ghlOauthRouter = express.Router();
ghlOauthRouter.get("/callback", async (req: Request, res: Response) => {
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
  const decoded = finishConnection("ghl", state, req.headers.cookie);
  if (decoded === "invalid") return res.status(400).send("Invalid or expired state");
  if (decoded === "other_browser") {
    return res.status(400).send("This connection was started in another browser. Close this page and start again from Callora.");
  }
  // The browser needs it no more. The vendor takes each code only once.
  res.clearCookie(CONNECT_COOKIES.ghl.name, { path: CONNECT_COOKIES.ghl.path });

  try {
    // Save no connection for an organisation that is being deleted (CAL-070).
    if (await isOrgClosed(decoded.organizationId)) {
      return res.status(400).send("This account can no longer be connected.");
    }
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
        accessToken: sealToken(tokens.accessToken),
        refreshToken: sealToken(tokens.refreshToken),
        tokenExpiresAt: new Date(Date.now() + (tokens.expiresIn - 60) * 1000),
        scope: tokens.scope,
        status: "ACTIVE",
      },
      update: {
        ghlLocationId: tokens.locationId,
        ghlCompanyId: tokens.companyId ?? null,
        accessToken: sealToken(tokens.accessToken),
        refreshToken: sealToken(tokens.refreshToken),
        tokenExpiresAt: new Date(Date.now() + (tokens.expiresIn - 60) * 1000),
        scope: tokens.scope,
        status: "ACTIVE",
        errorMessage: null,
      },
    });
    if (decoded.userId) await writeAuditLog({ user: decoded as AuthRequest["user"] }, "GHL_CONNECTION_CREATE", "GhlConnection");
    const appUrl = process.env.TENANT_APP_ORIGIN || "http://localhost:3000";
    res.redirect(`${appUrl}/integrations/ghl?connected=1`);
  } catch (err) {
    logger.error({ reason: failureReason(err), err: describeVendorError(err) }, "[ghl] oauth callback failed");
    res.status(500).send("The connection could not be completed. Close this page and try again from Callora.");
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
    // Store nothing new for an organisation that is being deleted (CAL-070).
    if (await isOrgClosed(conn.organizationId)) {
      return res.status(200).json({ ok: true, ignored: "org_closed" });
    }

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
        logger.warn({ err: errorCode(err) }, "[ghl webhook] ingest failed"),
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
        logger.warn({ err: errorCode(err) }, "[ghl webhook] opp ingest failed"),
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
        logger.warn({ err: errorCode(err) }, "[ghl webhook] inbound failed"),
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
    logger.warn({ err: errorCode(err) }, "[ghl internal] pushCallLogNote failed"),
  );
  res.status(202).json({ ok: true });
});

ghlInternalRouter.post("/push/booking", async (req: Request, res: Response) => {
  const { organizationId, bookingId } = req.body ?? {};
  if (!organizationId || !bookingId) return res.status(400).json({ error: "missing_fields" });
  const { pushBooking } = await import("../services/ghlSync.js");
  pushBooking({ organizationId, bookingId }).catch((err) =>
    logger.warn({ err: errorCode(err) }, "[ghl internal] pushBooking failed"),
  );
  res.status(202).json({ ok: true });
});
