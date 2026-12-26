import express, { Request, Response } from "express";
import { z } from "zod";
import { prisma, phonesToBlock, PHONE_PROBLEMS } from "@callora/shared";
import {
  authenticatePlatform,
  PlatformAuthRequest,
} from "../middleware/platformAuth.js";
import { writeAudit } from "../lib/audit.js";

const router = express.Router();
router.use(authenticatePlatform);

// GET /api/platform/dnc?source=&q=
router.get("/", async (req: Request, res: Response) => {
  const source = typeof req.query.source === "string" ? req.query.source : undefined;
  const q = typeof req.query.q === "string" ? req.query.q : undefined;

  const rows = await prisma.dncEntry.findMany({
    where: {
      ...(source ? { source } : {}),
      ...(q ? { phoneE164: { contains: q } } : {}),
    },
    orderBy: { addedAt: "desc" },
    take: 500,
  });
  res.json(rows);
});

// POST /api/platform/dnc { phoneE164, source, expiresAt? }: `phoneE164` as typed
const addSchema = z.object({
  phoneE164: z.string().max(64),
  source: z.string().min(1).max(64),
  expiresAt: z.string().datetime().optional(),
});

/** Name and code only: Prisma's text can repeat the phone number. */
const describe = (err: unknown) => {
  const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
  return { name, code };
};

type Outcome = "added" | "extended" | "already";

/**
 * Block the number until `expiresAt`, or for good if null. An entry it already
 * has is only ever made to last longer; its source and date stay, as the proof
 * of the first request.
 */
async function block(phoneE164: string, source: string, expiresAt: Date | null): Promise<Outcome> {
  try {
    await prisma.dncEntry.create({ data: { phoneE164, source, expiresAt } });
    return "added";
  } catch (err: unknown) {
    if (describe(err).code !== "P2002") throw err;
  }
  const { count } = await prisma.dncEntry.updateMany({
    where: { phoneE164, expiresAt: expiresAt ? { lt: expiresAt } : { not: null } },
    data: { expiresAt },
  });
  return count > 0 ? "extended" : "already";
}

router.post("/", async (req: Request, res: Response) => {
  const parsed = addSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input", details: parsed.error.flatten() });
  }
  const refuse = (status: number, text: string) => res.status(status).json({ error: text, explanation: text });

  const { source } = parsed.data;
  const expiresAt = parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null;
  // It would be saved and block nothing.
  if (expiresAt && expiresAt <= new Date()) return refuse(400, "The expiry date has passed.");
  // An opt-out: every number the text can mean counts.
  const read = phonesToBlock(parsed.data.phoneE164);
  if ("problem" in read) return refuse(400, PHONE_PROBLEMS[read.problem]);

  try {
    const actor = (req as PlatformAuthRequest).platformUser!;
    const outcomes: Outcome[] = [];
    for (const { e164 } of read.phones) {
      const outcome = await block(e164, source, expiresAt);
      outcomes.push(outcome);
      if (outcome === "already") continue;
      await writeAudit({
        actorType: "PLATFORM",
        actorId: actor.id,
        action: outcome === "added" ? "dnc_added" : "dnc_extended",
        target: e164,
        metadata: { source, expiresAt: expiresAt?.toISOString() ?? null },
      });
    }
    if (outcomes.every((o) => o === "already")) return refuse(409, "This number is already on the list.");
    const readAs = read.phones[0].e164;
    const entry = await prisma.dncEntry.findUnique({ where: { phoneE164: readAs } });
    res.status(outcomes.includes("added") ? 201 : 200).json({ ...entry, readAs });
  } catch (err: unknown) {
    console.error("[dnc POST] error:", describe(err));
    refuse(500, "The number could not be saved. Please try again.");
  }
});

// DELETE /api/platform/dnc/:phone (URL-encoded E.164)
router.delete("/:phone", async (req: Request, res: Response) => {
  const phone = decodeURIComponent(req.params.phone);
  try {
    await prisma.dncEntry.delete({ where: { phoneE164: phone } });
    const actor = (req as PlatformAuthRequest).platformUser!;
    await writeAudit({
      actorType: "PLATFORM",
      actorId: actor.id,
      action: "dnc_removed",
      target: phone,
    });
    res.json({ ok: true });
  } catch (err: unknown) {
    if (describe(err).code === "P2025") {
      return res.status(404).json({ error: "Not found" });
    }
    console.error("[dnc DELETE] error:", describe(err));
    res.status(500).json({ error: "Failed to remove DNC entry" });
  }
});

export default router;
