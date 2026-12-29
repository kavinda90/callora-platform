import express, { Request, Response } from "express";
import { prisma, findBlacklisted, phonesToBlock, PHONE_PROBLEMS, type ReadPhone, serverError } from "@callora/shared";
import { authenticate, AuthRequest, requireRole } from "../middleware/requireAuth.js";

const router = express.Router();
router.use(authenticate);

// GET /blacklist
router.get("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const list = await prisma.blacklist.findMany({
      where: { organizationId },
      orderBy: { createdAt: "desc" },
    });
    res.json(list);
  } catch (error) {
    serverError(res, error);
  }
});

const MAX_LENGTH = 64;
/**
 * Every call reads all of an organisation's entries, twice, the second time while
 * it holds the campaign's lock (CAL-097). 20,000 ordinary entries took 17 to 20 ms
 * per check, and this list is filled one number at a time. Only adding is
 * limited: a list that is already longer keeps blocking.
 */
export const MAX_ENTRIES = Math.max(0, Number(process.env.BLACKLIST_MAX_ENTRIES)) || 10_000;

/** `error` as before; the frontend shows `explanation` to the customer. */
function refuse(res: Response, status: number, text: string, more: Record<string, unknown> = {}) {
  return res.status(status).json({ error: text, explanation: text, ...more });
}

/**
 * Has an entry for this very number. The comparison by digits also finds another
 * number that ends the same; that one can be removed without a thought for this.
 */
async function hasOwnEntry(organizationId: string, { e164 }: ReadPhone): Promise<boolean> {
  const entry = await findBlacklisted(prisma, organizationId, e164);
  const read = entry && phonesToBlock(entry.phoneNumber);
  return !!read && "phones" in read && read.phones.some((phone) => phone.e164 === e164);
}

// POST /blacklist
router.post("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { phoneNumber, reason } = req.body as { phoneNumber?: unknown; reason?: unknown };

  if (!phoneNumber) return refuse(res, 400, PHONE_PROBLEMS.empty, { problem: "empty" });
  // The length as typed comes first: normalize() is slow on some long text.
  if (
    typeof phoneNumber !== "string" ||
    phoneNumber.length > MAX_LENGTH ||
    phoneNumber.normalize("NFKC").length > MAX_LENGTH
  ) {
    return refuse(res, 400, PHONE_PROBLEMS.not_a_number, { problem: "not_a_number" });
  }
  if (reason && typeof reason !== "string") return refuse(res, 400, "The reason must be text.");

  // An opt-out: every number the text can mean counts, as at the dial.
  const read = phonesToBlock(phoneNumber);
  if ("problem" in read) return refuse(res, 400, PHONE_PROBLEMS[read.problem], { problem: read.problem });
  const readAs = read.phones[0].e164;

  try {
    const known = await Promise.all(read.phones.map((phone) => hasOwnEntry(organizationId, phone)));
    if (known.every(Boolean)) {
      return refuse(res, 400, "Number already blacklisted", { readAs });
    }
    if ((await prisma.blacklist.count({ where: { organizationId } })) >= MAX_ENTRIES) {
      return refuse(
        res,
        409,
        `Your blacklist is full (${MAX_ENTRIES.toLocaleString("en-US")} numbers). ` +
          "This number was NOT added and can still be called. " +
          "Contact support to add more.",
        { code: "blacklist_full", limit: MAX_ENTRIES }
      );
    }

    // Stored as typed: the digit comparison reads every number above out of it,
    // and Start, follow-ups and the sweep still compare the exact text.
    const entry = await prisma.blacklist.create({
      data: { phoneNumber, reason: (reason as string) || null, organizationId },
    });
    // Never confirm what doesn't block: a number that can't be found in the text
    // as typed gets an entry of its own.
    for (const { e164 } of read.phones) {
      if (await findBlacklisted(prisma, organizationId, e164)) continue;
      await prisma.blacklist.create({ data: { phoneNumber: e164, reason: entry.reason, organizationId } });
    }
    res.status(201).json({ ...entry, readAs });
  } catch (error: unknown) {
    // Name only: a database error's text can quote the number.
    console.error("[lead-service] blacklist add failed:", (error as { name?: unknown })?.name);
    refuse(res, 500, "The number could not be saved. Please try again.");
  }
});

// DELETE /blacklist/:id. Admins only: afterwards the number can be called again. (CAL-269)
router.delete("/:id", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const user = (req as AuthRequest).user!;
  const { organizationId } = user;
  try {
    const entry = await prisma.blacklist.findUnique({
      where: { id: req.params.id, organizationId },
    });
    if (!entry) return res.status(404).json({ error: "Not found" });

    // Together, and without the number. (CAL-274)
    await prisma.$transaction([
      prisma.blacklist.delete({ where: { id: req.params.id, organizationId } }),
      prisma.auditLog.create({
        data: {
          actorType: "TENANT_USER",
          actorId: user.userId,
          organizationId,
          targetOrganizationId: organizationId,
          action: "BLACKLIST_REMOVED",
          entity: "Blacklist",
          entityId: entry.id,
          ...("impersonatedBy" in user && { metadata: { byOperator: true } }),
        },
      }),
    ]);
    res.json({ success: true });
  } catch (error) {
    serverError(res, error);
  }
});

export default router;
