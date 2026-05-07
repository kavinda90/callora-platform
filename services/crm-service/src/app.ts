import express, { type Express } from "express";
import cors from "cors";
import { prisma, makeHealthHandler, wireObservabilityFront } from "@callora/shared";
import contactsRouter from "./routes/contacts.js";
import notesRouter from "./routes/notes.js";
import tasksRouter from "./routes/tasks.js";
import dealsRouter from "./routes/deals.js";
import privacyRouter from "./routes/privacy.js";
import webhooksRouter from "./routes/webhooks.js";
import ghlRouter from "./routes/ghl.js";
import { ghlOauthRouter, ghlWebhookRouter, ghlInternalRouter, ghlWorkflowRouter, ghlEmbedRouter } from "./routes/ghlPublic.js";

export function createApp(): Express {
  const app = express();
  const finishObs = wireObservabilityFront(app, "crm-service");
  app.use(
    cors({
      origin: process.env.TENANT_APP_ORIGIN || "http://localhost:3000",
      credentials: true,
    })
  );
  // Wave G1 — GHL webhook FIRST (uses express.raw for HMAC verification).
  app.use("/api/ghl-webhook", ghlWebhookRouter);
  app.use(express.json({ limit: "5mb" }));

  app.get(
    "/health",
    makeHealthHandler({
      serviceName: "crm-service",
      pingDb: () => prisma.$queryRaw`SELECT 1`,
    })
  );

  app.use("/api/contacts", contactsRouter);
  app.use("/api/notes", notesRouter);
  app.use("/api/tasks", tasksRouter);
  app.use("/api/deals", dealsRouter);
  app.use("/api/privacy", privacyRouter);
  app.use("/api/webhooks", webhooksRouter);
  // Wave G1 — GHL tenant routes + public OAuth callback.
  app.use("/api/ghl", ghlRouter);
  app.use("/api/ghl-oauth", ghlOauthRouter);
  app.use("/internal/ghl", ghlInternalRouter);
  // Wave G2 — Workflow custom-action endpoint (no tenant JWT; signed body).
  app.use("/api/ghl-workflow", ghlWorkflowRouter);
  // Wave G3 — embed session resolver (no tenant JWT; locationId or signed token).
  app.use("/api/ghl-embed", ghlEmbedRouter);
  finishObs();
  return app;
}

export { contactsRouter, notesRouter, tasksRouter, dealsRouter, privacyRouter, webhooksRouter };
export { default as ghlRouter } from "./routes/ghl.js";
export { ghlOauthRouter, ghlWebhookRouter } from "./routes/ghlPublic.js";
