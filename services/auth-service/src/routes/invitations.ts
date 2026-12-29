/** `/api/auth/invitations`: inviting people to a team, and joining one (CAL-259). */
import express, { type NextFunction, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { isStrongPassword, passwordChecks, serverError } from "@callora/shared";
import { requireAuthNotBlocked, type AuthRequest } from "../middleware/requireAuth.js";
import { normalizeEmail } from "../lib/account.js";
import { displayName } from "../lib/displayName.js";
import {
  acceptInvitation, hasAccount, InvitationRefused, invite, listInvitations, previewInvitation, resend, withdraw, type Sent,
} from "../lib/invitations.js";
import { sendNotificationEmail } from "../lib/notify.js";
import { orgRateLimit } from "../lib/rateLimit.js";

const router = express.Router();
const TENANT_APP_ORIGIN = process.env.TENANT_APP_ORIGIN || "http://localhost:3000";
const EMAIL_TIMEOUT_MS = 10_000;

function refuse(res: Response, err: unknown): void {
  if (err instanceof InvitationRefused) {
    res.status(err.status).json({ error: err.code, message: err.message, ...err.details });
    return;
  }
  // Someone signed up with the address in the same moment.
  if ((err as { code?: unknown } | null)?.code === "P2002") return refuse(res, hasAccount());
  serverError(res, err);
}

/** The email would go out in the customer's name. */
function notImpersonated(req: Request, res: Response, next: NextFunction) {
  if ("impersonatedBy" in (req as AuthRequest).user!) {
    return res.status(403).json({
      error: "IMPERSONATION_NOT_ALLOWED",
      message: "People can't be invited while signed in as this customer.",
    });
  }
  next();
}
const changeLimit = orgRateLimit({
  name: "team-invitations",
  points: 30,
  duration: 3600,
  message: "Too many changes to invitations. Try again in an hour.",
});
const callerOf = (req: Request) => {
  const { organizationId, userId } = (req as AuthRequest).user!;
  return { organizationId, userId };
};

/** After the commit: an invitation whose email fails stays, and can be sent again. */
async function email({ invitation, inviterEmail, token }: Sent, organizationId: string) {
  const outcome = await sendNotificationEmail(
    "teamInvitation",
    invitation.email,
    // In the part after "#", which browsers don't send, so it stays out of server logs.
    { inviterEmail, acceptUrl: `${TENANT_APP_ORIGIN}/accept-invitation#token=${token}` },
    { organizationId, timeoutMs: EMAIL_TIMEOUT_MS },
  );
  return { invitation, email: outcome };
}

router.get("/", requireAuthNotBlocked, async (req: Request, res: Response) => {
  try {
    res.json(await listInvitations(callerOf(req).organizationId));
  } catch (err) {
    refuse(res, err);
  }
});

const inviteSchema = z.object({ email: z.string().trim().email().max(254), role: z.enum(["ADMIN", "MEMBER"]) });

router.post("/", requireAuthNotBlocked, notImpersonated, changeLimit, async (req: Request, res: Response) => {
  const parsed = inviteSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "INVALID_INPUT", message: "Enter a valid email address and choose Admin or Member." });
  }
  try {
    const caller = callerOf(req);
    const sent = await invite(caller, normalizeEmail(parsed.data.email), parsed.data.role);
    res.status(201).json(await email(sent, caller.organizationId));
  } catch (err) {
    refuse(res, err);
  }
});

router.post("/:id/resend", requireAuthNotBlocked, notImpersonated, changeLimit, async (req: Request, res: Response) => {
  try {
    const caller = callerOf(req);
    res.json(await email(await resend(caller, req.params.id), caller.organizationId));
  } catch (err) {
    refuse(res, err);
  }
});

router.delete("/:id", requireAuthNotBlocked, notImpersonated, changeLimit, async (req: Request, res: Response) => {
  try {
    await withdraw(callerOf(req), req.params.id);
    res.json({ success: true });
  } catch (err) {
    refuse(res, err);
  }
});

// No session from here on: the link is the proof. POST, so that opening it does nothing.
router.post("/preview", async (req: Request, res: Response) => {
  try {
    res.json(await previewInvitation(req.body?.token));
  } catch (err) {
    refuse(res, err);
  }
});

const acceptSchema = z.object({ name: displayName, password: z.string().max(200) });

router.post("/accept", async (req: Request, res: Response) => {
  const parsed = acceptSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "INVALID_INPUT", message: "Enter your name, up to 80 characters without links, and a password." });
  }
  const { name, password } = parsed.data;
  if (!isStrongPassword(password)) {
    return res.status(400).json({
      error: "WEAK_PASSWORD",
      message: "Password must be at least 8 characters and include upper, lower, digit, and special character.",
      checks: passwordChecks(password),
    });
  }
  try {
    await acceptInvitation(req.body?.token, name, () => bcrypt.hash(password, 10));
    res.status(201).json({ success: true });
  } catch (err) {
    refuse(res, err);
  }
});

export default router;
