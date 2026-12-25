/**
 * Internal cross-channel signal router — Wave D.
 *
 * Mounted at /internal/outreach (NOT exposed via gateway). Calling-service
 * POSTs here when a Vapi call completes so the outreach orchestrator can
 * mark the recipient BOOKED + stop further sends.
 *
 *   POST /internal/outreach/call-result
 *     body: {
 *       outreachRecipientId: string,
 *       callLogId?: string,
 *       disposition: "BOOKED" | "INTERESTED" | "NOT_INTERESTED" | "NO_ANSWER" | "FAILED" | "OTHER",
 *       summary?: string
 *     }
 */

import express, { type Request, type Response } from "express";
import { z } from "zod";
import { prisma, logger } from "@callora/shared";

const router = express.Router();

const callResultSchema = z.object({
  outreachRecipientId: z.string().min(1),
  callLogId: z.string().optional(),
  disposition: z.enum([
    "BOOKED",
    "INTERESTED",
    "NOT_INTERESTED",
    "NO_ANSWER",
    "FAILED",
    "OTHER",
  ]),
  summary: z.string().max(2000).optional(),
});

router.post("/call-result", async (req: Request, res: Response) => {
  const parsed = callResultSchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ error: "invalid_body", details: parsed.error.flatten() });
  }
  const { outreachRecipientId, disposition, callLogId } = parsed.data;

  const recipient = await prisma.outreachRecipient.findUnique({
    where: { id: outreachRecipientId },
  });
  if (!recipient) return res.status(404).json({ error: "not_found" });

  const seq = await prisma.outreachSequence.findUnique({
    where: { id: recipient.sequenceId },
    select: { stopOnCallBooked: true },
  });

  let newStatus: typeof recipient.status | null = null;
  if (disposition === "BOOKED" && seq?.stopOnCallBooked) {
    newStatus = "BOOKED";
  } else if (disposition === "NOT_INTERESTED" || (disposition === "INTERESTED" && seq?.stopOnCallBooked)) {
    // Interested without a booking: the customer takes over, but it is no booking.
    newStatus = "STOPPED";
  }

  if (callLogId) {
    await prisma.outreachRecipient.update({
      where: { id: recipient.id },
      data: { lastCallLogId: callLogId },
    });
  }
  // Counted once if the report comes twice, and an opt-out or a reply stays.
  const changed = newStatus
    ? await prisma.outreachRecipient.updateMany({
        where: { id: recipient.id, status: { notIn: ["BOOKED", "REPLIED", "UNSUBSCRIBED", "BOUNCED"] } },
        data: { status: newStatus, nextActionAt: null },
      })
    : { count: 0 };

  if (newStatus === "BOOKED" && changed.count === 1) {
    await prisma.outreachSequence.update({
      where: { id: recipient.sequenceId },
      data: { totalBooked: { increment: 1 } },
    });
  }

  logger.info(
    { outreachRecipientId, disposition, newStatus },
    "[outreach-internal] call result applied",
  );
  res.json({ ok: true, status: changed.count && newStatus ? newStatus : recipient.status });
});

export default router;
