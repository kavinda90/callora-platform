/**
 * Cold-email tracking endpoints (PUBLIC — no auth, HMAC-signed URLs).
 *
 *   GET /api/cold-email/track/open/:sendId/:hash.gif    1×1 transparent pixel
 *   GET /api/cold-email/track/click/:sendId/:hash       redirect to ?u=<url>
 *
 * Hash is the truncated HMAC-SHA256 of lib/coldEmailRender.ts; a click's covers the
 * target too, so that our link can't be pointed at another page. Forged URLs
 * (including hash mismatches across re-rotated secrets) are silently ignored
 * for the pixel and 404 for clicks — we never confirm or deny existence.
 *
 * Counts increment idempotently:
 *   - openedAt is set once; openCount increments every fetch
 *   - clickedAt is set once; clickCount increments every fetch
 *   - sequence aggregate counters increment ONLY on first hit
 */

import express, { type Request, type Response } from "express";
import { prisma } from "@callora/shared";
import { isWebLink, verifyClickHash, verifyTrackingHash } from "../lib/coldEmailRender.js";

const router = express.Router();

const PIXEL = Buffer.from(
  // 1×1 transparent GIF
  "R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==",
  "base64",
);

router.get("/open/:sendId/:hashWithExt", async (req: Request, res: Response) => {
  const { sendId } = req.params;
  const hash = req.params.hashWithExt.replace(/\.gif$/i, "");

  // Always serve the pixel — opaque about validity.
  res.setHeader("Content-Type", "image/gif");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.status(200).end(PIXEL);

  if (!verifyTrackingHash(sendId, hash)) return;

  try {
    const send = await prisma.coldSend.findUnique({ where: { id: sendId } });
    if (!send) return;
    const isFirstOpen = !send.openedAt;
    await prisma.coldSend.update({
      where: { id: sendId },
      data: {
        openCount: { increment: 1 },
        ...(isFirstOpen
          ? { openedAt: new Date(), status: send.status === "SENT" || send.status === "DELIVERED" ? "OPENED" : send.status }
          : {}),
      },
    });
    if (isFirstOpen) {
      await prisma.coldSequence.update({
        where: { id: send.sequenceId },
        data: { totalOpened: { increment: 1 } },
      });
    }
  } catch {
    /* tracking errors are silent — never break the pixel */
  }
});

router.get("/click/:sendId/:hash", async (req: Request, res: Response) => {
  const { sendId, hash } = req.params;
  const target = req.query.u;

  if (typeof target !== "string" || !verifyClickHash(sendId, target, hash)) {
    return res.status(404).send("not_found");
  }
  // Defense — only allow http(s) targets.
  if (!isWebLink(target)) {
    return res.status(400).send("bad_target");
  }

  try {
    const send = await prisma.coldSend.findUnique({ where: { id: sendId } });
    if (send) {
      const isFirstClick = !send.clickedAt;
      await prisma.coldSend.update({
        where: { id: sendId },
        data: {
          clickCount: { increment: 1 },
          ...(isFirstClick ? { clickedAt: new Date(), status: "CLICKED" } : {}),
        },
      });
      if (isFirstClick) {
        await prisma.coldSequence.update({
          where: { id: send.sequenceId },
          data: { totalClicked: { increment: 1 } },
        });
        // Optional stop-on-click handling.
        const seq = await prisma.coldSequence.findUnique({
          where: { id: send.sequenceId },
          select: { stopOnClick: true },
        });
        if (seq?.stopOnClick) {
          await prisma.coldRecipient.update({
            where: { id: send.recipientId },
            data: { status: "REPLIED", nextSendAt: null },
          });
        }
      }
    }
  } catch {
    /* swallow */
  }

  res.redirect(302, target);
});

export default router;
