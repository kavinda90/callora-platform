/**
 * Tenant webhook delivery worker.
 *
 * One job = one WebhookDelivery row. The worker loads the row, POSTs to
 * the configured URL, signs the request body with the tenant's HMAC secret,
 * updates the delivery row with the response, and lets BullMQ retry per
 * the configured backoff [30s, 5m, 30m].
 *
 * Status transitions:
 *   PENDING (initial)
 *     → SUCCESS  on 2xx
 *     → FAILED   on 4xx (non-429)  — terminal, no retry
 *     → RETRYING on 429 / 5xx / network err  — BullMQ retries
 *     → FAILED   on a redirect, or a destination that isn't public (see publicPost)
 *     → FAILED   when attempts exhausted
 *     → FAILED   when the organisation is blocked (CAL-124); "redeliver" works later
 */
import crypto from "node:crypto";
import type { Job } from "bullmq";
import { prisma, logger, isOrgBlocked, DestinationNotAllowedError, PublicRequestError } from "@callora/shared";
import {
  postPublic,
  type PublicPostResponse,
} from "../lib/publicPost.js";

export interface WebhookDeliveryJobData {
  deliveryId: string;
}

/** Written by whoever couldn't queue the delivery (also notification-service). */
const NOT_QUEUED = "could not be queued";

// Per-attempt delays. Index 0 = first retry (i.e. between attempts 1 & 2).
const RETRY_DELAYS_MS = [30_000, 5 * 60_000, 30 * 60_000];

function hmacSign(secret: string, body: string): string {
  return crypto.createHmac("sha256", secret).update(body).digest("hex");
}

export async function webhookDeliveryWorker(
  job: Job<WebhookDeliveryJobData>
): Promise<{ status: string; code?: number }> {
  const { deliveryId } = job.data;
  const delivery = await prisma.webhookDelivery.findUnique({
    where: { id: deliveryId },
    include: { webhook: true },
  });
  if (!delivery) {
    logger.warn({ deliveryId }, "[tenant-webhook] delivery row missing");
    return { status: "MISSING" };
  }
  // Its job reached the queue after the person was told that it wouldn't.
  if (delivery.status === "FAILED" && delivery.responseBody === NOT_QUEUED) return { status: "FAILED" };
  if (
    !delivery.webhook ||
    delivery.webhook.deletedAt ||
    !delivery.webhook.active
  ) {
    await prisma.webhookDelivery.update({
      where: { id: delivery.id },
      data: { status: "FAILED", responseBody: "webhook inactive or deleted" },
    });
    return { status: "FAILED" };
  }

  if (await isOrgBlocked(delivery.webhook.organizationId)) {
    await prisma.webhookDelivery.update({
      where: { id: delivery.id },
      data: { status: "FAILED", responseBody: "organisation blocked" },
    });
    return { status: "FAILED" };
  }

  const body = JSON.stringify(delivery.payload);
  const signature = hmacSign(delivery.webhook.secret, body);
  const timestamp = new Date().toISOString();

  const attemptNumber = delivery.attempts + 1;

  let resp: PublicPostResponse | null = null;
  let failure: string | null = null;
  let refused = false;

  try {
    resp = await postPublic(delivery.webhook.url, {
      headers: {
        "content-type": "application/json",
        "x-callora-event": delivery.event,
        "x-callora-delivery": delivery.id,
        "x-callora-signature": `sha256=${signature}`,
        "x-callora-timestamp": timestamp,
      },
      body,
    });
  } catch (err) {
    refused = err instanceof DestinationNotAllowedError;
    failure = err instanceof PublicRequestError ? err.code : "REQUEST_FAILED";
  }

  let nextStatus: "SUCCESS" | "FAILED" | "RETRYING";
  const status = resp?.status ?? 0;
  const redirected = status >= 300 && status < 400;
  if (status >= 200 && status < 300) {
    nextStatus = "SUCCESS";
  } else if (refused || redirected || (status >= 400 && status < 500 && status !== 429)) {
    nextStatus = "FAILED";
  } else {
    nextStatus = "RETRYING";
  }

  // What the tenant can read. Postgres text can't hold a NUL character.
  let responseBody: string;
  if (refused) responseBody = "destination not allowed";
  else if (redirected) responseBody = "redirects are not followed";
  else if (resp) responseBody = resp.text.replace(/\u0000/g, "");
  else responseBody = `network: ${failure}`;

  const maxAttempts = job.opts.attempts ?? RETRY_DELAYS_MS.length + 1;
  const isFinalAttempt = attemptNumber >= maxAttempts;
  if (nextStatus === "RETRYING" && isFinalAttempt) {
    nextStatus = "FAILED";
  }

  await prisma.webhookDelivery.update({
    where: { id: delivery.id },
    data: {
      attempts: attemptNumber,
      lastAttemptAt: new Date(),
      responseCode: resp?.status ?? null,
      responseBody,
      status: nextStatus,
    },
  });

  if (nextStatus === "RETRYING") {
    const delay =
      RETRY_DELAYS_MS[Math.min(attemptNumber - 1, RETRY_DELAYS_MS.length - 1)];
    // Kept by BullMQ and logged: a code or status, never the URL or an address.
    const reason = failure ?? `webhook responded ${status}`;
    throw new Error(`${reason} (will retry in ${Math.round(delay / 1000)}s)`);
  }

  return { status: nextStatus, code: resp?.status };
}

export const __testing = { hmacSign };
