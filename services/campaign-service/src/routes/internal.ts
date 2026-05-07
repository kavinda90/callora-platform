/**
 * Wave G2 — internal RPC for sister services.
 *
 * Currently exposes:
 *   POST /internal/enqueue-call   { campaignId, organizationId, leadIds[] }
 *     Enqueues a single processCampaignCalls job. Used by the GHL
 *     workflow custom-action endpoint in crm-service.
 *
 * No tenant auth — east-west traffic only; gateway never proxies /internal/*.
 */

import express, { type Request, type Response } from "express";
import { callQueue } from "../lib/queue.js";

const router = express.Router();

router.post("/enqueue-call", async (req: Request, res: Response) => {
  const { campaignId, organizationId, leadIds } = req.body ?? {};
  if (!campaignId || !organizationId || !Array.isArray(leadIds) || !leadIds.length) {
    return res.status(400).json({ error: "missing_fields" });
  }
  const job = await callQueue.add(
    "processCampaignCalls",
    { campaignId, organizationId, leadIds },
    { jobId: `ghl-workflow:${campaignId}:${leadIds[0]}:${Date.now()}` },
  );
  res.status(202).json({ ok: true, jobId: job.id });
});

export default router;
