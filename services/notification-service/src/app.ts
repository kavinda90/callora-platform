import express, { type Express } from "express";
import { prisma, makeHealthHandler, wireObservabilityFront } from "@callora/shared";
import sendRouter from "./routes/send.js";
import emailComplianceRouter from "./routes/emailCompliance.js";
import emailMarketingRouter from "./routes/emailMarketing.js";
import resendWebhookRouter from "./routes/resendWebhook.js";
import coldEmailAdminRouter from "./routes/coldEmailAdmin.js";
import coldEmailSequencesRouter from "./routes/coldEmailSequences.js";
import coldEmailTrackingRouter from "./routes/coldEmailTracking.js";
import coldEmailInboundRouter from "./routes/coldEmailInbound.js";
import outreachSequencesRouter from "./routes/outreachSequences.js";
import outreachInternalRouter from "./routes/outreachInternal.js";
import coldEmailDomainsRouter, { senderRouter as coldEmailSendersRouter } from "./routes/coldEmailDomains.js";

/**
 * Mount the Resend inbound webhook on the raw-body parser. MUST be
 * registered BEFORE express.json() so HMAC signature verification sees the
 * unmodified bytes. Same pattern as Stripe in billing-service.
 */
export function mountResendWebhook(app: Express): void {
  // The router itself calls express.raw() on the only route it owns.
  app.use("/api/email", resendWebhookRouter);
}

export function createApp(): Express {
  const app = express();
  const finishObs = wireObservabilityFront(app, "notification-service");

  // Resend webhook FIRST (raw body for signature verification).
  mountResendWebhook(app);
  // Cold-email inbound webhook is also raw-body (HMAC). Mount BEFORE json.
  app.use("/api/cold-email/inbound", coldEmailInboundRouter);

  // JSON parser for everything else.
  app.use(express.json({ limit: "5mb" }));

  app.get(
    "/health",
    makeHealthHandler({
      serviceName: "notification-service",
      pingDb: () => prisma.$queryRaw`SELECT 1`,
    })
  );

  app.use("/internal", sendRouter);
  // Cross-channel call-result signal — Wave D. Internal-only.
  app.use("/internal/outreach", outreachInternalRouter);
  app.use("/api/email", emailComplianceRouter);
  app.use("/api/email-marketing", emailMarketingRouter);

  // Cold email — Wave A. Admin (pool ops) is gated by COLD_EMAIL_ADMIN_TOKEN
  // inside the router; tenant routes require the standard tenant JWT.
  app.use("/api/cold-email/admin", coldEmailAdminRouter);
  app.use("/api/cold-email/sequences", coldEmailSequencesRouter);
  // Wave E — tenant-owned domains + senders.
  app.use("/api/cold-email/domains", coldEmailDomainsRouter);
  app.use("/api/cold-email/senders", coldEmailSendersRouter);
  // Wave B — public tracking endpoints (HMAC-signed URLs, no auth).
  app.use("/api/cold-email/track", coldEmailTrackingRouter);
  // Wave D — multi-channel outreach (email + call interleaved). Tenant JWT.
  app.use("/api/outreach/sequences", outreachSequencesRouter);

  finishObs();
  return app;
}

export {
  sendRouter as notificationSendRouter,
  emailComplianceRouter,
  emailMarketingRouter,
  resendWebhookRouter,
  coldEmailAdminRouter,
  coldEmailSequencesRouter,
  coldEmailTrackingRouter,
  coldEmailInboundRouter,
  outreachSequencesRouter,
  outreachInternalRouter,
};
