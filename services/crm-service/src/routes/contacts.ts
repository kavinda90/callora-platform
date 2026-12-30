import express, { Request, Response } from "express";
import { z } from "zod";
import { oldPhoneForms, parsePhone, phoneKey, PHONE_PROBLEMS, prisma, serverError } from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";
import { writeAuditLog } from "../lib/audit.js";

const router = express.Router();

router.use(authenticate);

router.get("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { search } = req.query;
  try {
    const contacts = await prisma.contact.findMany({
      where: {
        organizationId,
        ...(search
          ? {
              OR: [
                { businessName: { contains: String(search), mode: "insensitive" } },
                { phone: { contains: String(search) } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: "desc" },
    });
    res.json(contacts);
  } catch (err) {
    serverError(res, err);
  }
});

router.get("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const contact = await prisma.contact.findFirst({
      where: { id: req.params.id, organizationId },
      // Linked rows are limited too: one stored for another organisation stays hidden (CAL-103).
      include: {
        leads: { where: { organizationId } },
        deals: { where: { organizationId } },
        tasks: { where: { organizationId } },
        notes: { where: { organizationId }, orderBy: { createdAt: "desc" } },
      },
    });
    if (!contact) return res.status(404).json({ error: "Not found" });
    res.json(contact);
  } catch (err) {
    serverError(res, err);
  }
});

const text = (max: number) => z.string().trim().max(max, `Use at most ${max} characters.`).regex(/^[^\0]*$/, "This has a character that can't be stored.");
/** Empty clears it. */
const optional = (field: z.ZodString) =>
  z.preprocess((value) => (typeof value === "string" && !value.trim() ? null : value), field.nullish());
const fields = {
  businessName: text(200).min(1, "Enter a name."),
  address: optional(text(500)),
  // In small letters, as campaigns and cold replies look for it.
  email: optional(text(254).email("This is not an email address.").toLowerCase()),
};
const newContact = z.object({ ...fields, phone: z.unknown() });
const changedContact = z.object({ ...fields, businessName: fields.businessName.optional() });

function refuse(res: Response, status: number, error: string, explanation: string) {
  return res.status(status).json({ error, explanation });
}
const invalid = (res: Response, error: z.ZodError) => {
  const { path, message } = error.issues[0];
  return refuse(res, 400, "invalid_request", path[0] === "businessName" && /^(Required|Expected)/.test(message) ? "Enter a name." : message);
};
const codeOf = (err: unknown) => (err as { code?: unknown } | null)?.code;

/** Every way this number can be stored that isn't another number too: a lead has ten digits, GoHighLevel sends +1 (CAL-281). */
function formsOf(phone: string): string[] {
  const read = parsePhone(phone);
  return "problem" in read ? [phone] : [...new Set([phone, ...oldPhoneForms(read).filter((form) => phoneKey(form) === read.e164)])];
}

const HISTORY_LIMIT = 50;

/**
 * What happened with a contact, newest first (CAL-268). Leads aren't linked to a
 * contact when they are found, so those with its phone number count too. Every part is limited
 * to the organisation: an old link can lead to another one (CAL-103).
 */
router.get("/:id/timeline", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const contact = await prisma.contact.findFirst({
      where: { id: req.params.id, organizationId },
      select: { id: true, phone: true },
    });
    if (!contact) return res.status(404).json({ error: "Not found" });

    const contactId = contact.id;
    const lead = { organizationId, OR: [{ contactId }, ...(contact.phone ? [{ phone: { in: formsOf(contact.phone) } }] : [])] };
    const own = { organizationId, deletedAt: null, OR: [{ contactId }, { lead }] };
    const take = HISTORY_LIMIT + 1;
    const [calls, notes, tasks, deals, emails] = await Promise.all([
      prisma.callLog.findMany({
        where: { lead, deletedAt: null },
        select: { id: true, status: true, duration: true, summary: true, createdAt: true },
        orderBy: { createdAt: "desc" },
        take,
      }),
      prisma.note.findMany({ where: own, select: { id: true, content: true, createdAt: true }, orderBy: { createdAt: "desc" }, take }),
      prisma.task.findMany({
        where: { ...own, completed: true, completedAt: { not: null } },
        select: { id: true, title: true, completedAt: true },
        orderBy: { completedAt: "desc" },
        take,
      }),
      prisma.deal.findMany({
        where: { organizationId, contactId, deletedAt: null },
        select: { id: true, title: true, createdAt: true },
        orderBy: { createdAt: "desc" },
        take,
      }),
      prisma.emailSend.findMany({
        where: { organizationId, contactId, sentAt: { not: null } },
        select: { id: true, status: true, sentAt: true, campaign: { select: { subject: true } } },
        orderBy: { sentAt: "desc" },
        take,
      }),
    ]);

    type Entry = { type: string; at: Date; sourceId: string; payload: Record<string, unknown> };
    const events: Entry[] = [];
    for (const { id, createdAt, summary, ...call } of calls) {
      // Until an outreach call has a result, its summary is our own note to match it by.
      const payload = { ...call, summary: summary?.startsWith("__outreach_recipient__:") ? null : summary };
      events.push({ type: "CALL", at: createdAt, sourceId: id, payload });
    }
    for (const { id, createdAt, ...payload } of notes) events.push({ type: "NOTE", at: createdAt, sourceId: id, payload });
    for (const { id, completedAt, title } of tasks) events.push({ type: "TASK_COMPLETED", at: completedAt!, sourceId: id, payload: { title } });
    for (const { id, createdAt, title } of deals) events.push({ type: "DEAL_CREATED", at: createdAt, sourceId: id, payload: { title } });
    for (const { id, sentAt, status, campaign } of emails) {
      events.push({ type: "EMAIL_SENT", at: sentAt!, sourceId: id, payload: { subject: campaign.subject, status } });
    }
    events.sort((a, b) => b.at.getTime() - a.at.getTime());
    res.json({ events: events.slice(0, HISTORY_LIMIT), hasMore: events.length > HISTORY_LIMIT });
  } catch (err) {
    serverError(res, err);
  }
});

router.post("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const parsed = newContact.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const read = parsePhone(parsed.data.phone);
  if ("problem" in read) return refuse(res, 400, "invalid_phone", PHONE_PROBLEMS[read.problem]);
  const exists = () => refuse(res, 409, "contact_exists", "You already have a contact with this phone number.");
  try {
    const { businessName, address, email } = parsed.data;
    const known = await prisma.contact.findFirst({
      where: { organizationId, phone: { in: formsOf(read.e164) } },
      select: { id: true },
    });
    if (known) return exists();
    const contact = await prisma.contact.create({
      data: { businessName, phone: read.e164, address, email, organizationId },
    });
    res.status(201).json(contact);
  } catch (err) {
    if (codeOf(err) === "P2002") return exists(); // Added by another request meanwhile.
    serverError(res, err);
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const parsed = changedContact.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const { businessName, address, email } = parsed.data;
  try {
    const { count } = await prisma.contact.updateMany({
      where: { id: req.params.id, organizationId },
      data: { businessName, address, email, updatedAt: new Date() },
    });
    if (!count) return res.status(404).json({ error: "Not found" });
    res.json({ success: true });
  } catch (err) {
    serverError(res, err);
  }
});

/** Its leads, notes and tasks stay, without the link. A deal can't be without a contact. */
router.delete("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const { count } = await prisma.contact.deleteMany({ where: { id: req.params.id, organizationId } });
    if (!count) return res.status(404).json({ error: "Not found" });
    await writeAuditLog(req, "CONTACT_DELETE", "Contact", req.params.id);
    res.json({ success: true });
  } catch (err) {
    if (codeOf(err) === "P2003") {
      return refuse(res, 409, "contact_has_deals", "This contact still has deals. Delete them first.");
    }
    serverError(res, err);
  }
});

export default router;
