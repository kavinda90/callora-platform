/**
 * Callora compact deploy — `io` bundle.
 *
 * Single Node process for external-IO services:
 *   - calling-service: Vapi outbound + public webhook (raw body, HMAC)
 *   - billing-service: Stripe Checkout/Portal + webhook (raw body, sig)
 *   - notification-service: SMTP send (/internal/send-email)
 *
 * Listens on PORT (default 4004). Sits behind the edge bundle.
 *
 * CRITICAL ORDERING: BOTH webhook routes (Vapi + Stripe) are mounted
 * BEFORE any express.json() middleware so the raw request bytes survive
 * for HMAC/signature verification.
 */
import "dotenv/config";

import express, { type RequestHandler } from "express";
import cors from "cors";
import {
  logger,
  registry,
  requestIdMiddleware,
  httpMetricsMiddleware,
  PROM_CONTENT_TYPE,
  guardApp,
  makeHealthHandler,
  prisma,
  reportError,
  requireInternalToken,
  requireSigningSecrets,
  warnWeakPepper,
} from "@callora/shared";

import {
  mountVapiWebhook,
  mountCallingRoutes,
} from "@callora/calling-service/dist/app.js";
import {
  mountStripeWebhook,
  mountBillingRoutes,
} from "@callora/billing-service/dist/app.js";
import {
  createApp as createNotificationApp,
  emailComplianceRouter,
} from "@callora/notification-service/dist/app.js";

const app = express();
const SERVICE = "callora-io";
const PORT = Number(process.env.PORT) || 4004;
// CAL-067: before any route; finishGuard() goes after the last one.
const finishGuard = guardApp(app, SERVICE);

app.use(requestIdMiddleware as unknown as RequestHandler);
app.use(httpMetricsMiddleware as unknown as RequestHandler);
app.get("/metrics", async (_req, res) => {
  res.setHeader("Content-Type", PROM_CONTENT_TYPE);
  res.send(await registry.metrics());
});
app.use(
  cors({
    origin: process.env.TENANT_APP_ORIGIN || "http://localhost:3000",
    credentials: true,
  })
);

// Only our own services may use these, whichever of the three answers (CAL-082).
app.use("/internal", requireInternalToken as unknown as RequestHandler);

// ---- 1. RAW-BODY webhooks first (Stripe signature + Vapi HMAC) ----------
mountStripeWebhook(app); // POST /api/billing/webhook (raw)
mountVapiWebhook(app);   // POST /api/vapi/webhook   (raw, set inside router)

// Unsubscribe links: public, and read no body, so before the parser.
app.use("/api/email", emailComplianceRouter as unknown as RequestHandler);

// ---- 2. JSON parser for all other routes --------------------------------
app.use(express.json({ limit: "5mb" }));

// ---- 3. Bundle-level health --------------------------------------------
// Always 200, so that Docker doesn't call the container unhealthy when the
// database is away; the status page reads the answer (CAL-317).
app.get("/health", makeHealthHandler({ serviceName: SERVICE, pingDb: () => prisma.$queryRaw`SELECT 1` }) as unknown as RequestHandler);

// ---- 4. Remaining JSON-bodied routes ------------------------------------
mountCallingRoutes(app); // /api/vapi/sync, /internal/...
mountBillingRoutes(app); // /api/billing/*, /internal/...
app.use(createNotificationApp()); // exposes /internal/send-email

finishGuard();

// CAL-174: the Gemini check asks billing, which is this process. Set here, after the
// imports, so that coldEmailBilling.ts, which reads it on load, keeps its old address.
process.env.BILLING_SERVICE_URL ||= "http://localhost:" + PORT;

requireSigningSecrets(["NEXTAUTH_SECRET"], ["COLD_EMAIL_TRACK_SECRET", "VAPI_WEBHOOK_SECRET"], ["INTERNAL_SERVICE_TOKEN"]);
warnWeakPepper();

app.listen(PORT, () => {
  logger.info({ service: SERVICE, port: PORT }, `[Callora] ${SERVICE} listening`);
});

// Boot workers AFTER server up.
async function bootWorkers() {
  try {
    const { startNumbersWorker, scheduleWeeklyPoolRotation, scheduleLeftNumbers } = await import(
      "@callora/calling-service/dist/workers/numbersWorker.js"
    );
    startNumbersWorker();
    scheduleWeeklyPoolRotation().catch((err) =>
      reportError("startup", "calling-service", err)
    );
    scheduleLeftNumbers().catch((err) => reportError("startup", "calling-service", err));
    logger.info("[io] calling numbersWorker booted");
  } catch (err) {
    reportError("startup", "calling-service", err);
  }
  try {
    const { startLostReports } = await import(
      "@callora/calling-service/dist/workers/lostReports.js"
    );
    startLostReports();
    logger.info("[io] calling lost-reports timer booted");
  } catch (err) {
    reportError("startup", "calling-service", err);
  }
  try {
    await import("@callora/billing-service/dist/workers/index.js");
    logger.info("[io] billing usage reporter + dunning booted");
  } catch (err) {
    reportError("startup", "billing-service", err);
  }
  try {
    await import("@callora/notification-service/dist/workers/index.js");
    logger.info("[io] notification email-campaign + automation workers booted");
  } catch (err) {
    reportError("startup", "notification-service", err);
  }
}
bootWorkers();
