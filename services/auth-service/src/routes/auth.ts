import express, { Request, Response } from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { z } from "zod";
import {
  prisma,
  assertSeatAvailableForLimit,
  SeatLimitExceededError,
  signTenantAccessToken,
  passwordChecks,
  isStrongPassword,
  internalHeaders,
  serverError,
  describeVendorError,
} from "@callora/shared";
import {
  requireAuth,
  requireAuthAllowUnverified,
  AuthRequest,
} from "../middleware/requireAuth.js";
import { findAccount, findActiveAccount, normalizeEmail } from "../lib/account.js";
import { takeEmailBudget, takeResetBudget } from "../lib/emailBudget.js";
import { loginGuard } from "../lib/loginGuard.js";

const router = express.Router();
const TRIAL_DAYS = Number(process.env.TRIAL_DAYS || 14);
const TENANT_APP_ORIGIN = process.env.TENANT_APP_ORIGIN || "http://localhost:3000";
const NOTIFICATION_SERVICE_URL =
  process.env.NOTIFICATION_SERVICE_URL ?? "http://localhost:4008";

function sha256(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

/** Compared for an address without an account, so that login takes as long as for one with. */
const NO_ACCOUNT_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 10);

function newVerifyToken(): { raw: string; hashed: string; exp: Date } {
  const raw = crypto.randomBytes(32).toString("hex");
  return {
    raw,
    hashed: sha256(raw),
    exp: new Date(Date.now() + 24 * 60 * 60 * 1000),
  };
}

async function sendNotificationEmail(
  template: string,
  to: string,
  data: Record<string, unknown>
): Promise<void> {
  try {
    const res = await fetch(`${NOTIFICATION_SERVICE_URL}/internal/send-email`, {
      method: "POST",
      headers: internalHeaders(),
      body: JSON.stringify({ template, to, data }),
    });
    if (!res.ok) console.error(`[email] ${template} not sent: notification-service answered ${res.status}`);
  } catch (err) {
    console.error(`[email] Failed to call notification-service for ${template}:`, (err as Error)?.name);
  }
}

function buildVerifyUrl(token: string): string {
  return `${TENANT_APP_ORIGIN}/verify-email?token=${token}`;
}

function rejectWeakPassword(res: Response, pw: string): boolean {
  if (isStrongPassword(pw)) return false;
  res.status(400).json({
    error: "WEAK_PASSWORD",
    message:
      "Password must be at least 8 chars and include upper, lower, digit, and special character.",
    checks: passwordChecks(pw),
  });
  return true;
}

/** Text that later appears in our emails: short, on one line, without a link. */
const displayName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((s) => !/[\u0000-\u001f\u007f\u2028\u2029]|:\/\/|www\./i.test(s));

const registerSchema = z.object({
  email: z.string().email().max(254),
  password: z.string(),
  name: displayName,
  orgName: displayName,
});

// REGISTER
router.post("/register", async (req: Request, res: Response) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "Missing or invalid fields",
      message: "Enter a valid email address, and names of up to 80 characters without links.",
    });
  }
  const { password, name, orgName } = parsed.data;
  const email = normalizeEmail(parsed.data.email);
  if (rejectWeakPassword(res, password)) return;

  try {
    // As typed: an older account may be stored with capitals.
    const existing = await findAccount(parsed.data.email);
    if (existing) return res.status(400).json({ error: "User exists" });

    const freePlan = await prisma.plan.findUnique({ where: { tier: "FREE" } });
    if (!freePlan) {
      return res
        .status(500)
        .json({ error: "FREE plan not configured. Run seed-plans." });
    }

    if (!takeEmailBudget(email)) {
      return res.status(429).json({
        error: "RATE_LIMITED",
        message: "We've sent several emails to this address already. Check your spam folder, or try again in an hour.",
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
    const verify = newVerifyToken();

    const user = await prisma.$transaction(async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => {
      const org = await tx.organization.create({
        data: { name: orgName, status: "TRIAL" },
      });
      await assertSeatAvailableForLimit(org.id, freePlan.seatLimit, tx);
      const user = await tx.user.create({
        data: {
          email,
          password: hashedPassword,
          name,
          role: "ADMIN",
          organizationId: org.id,
          emailVerified: false,
          verifyToken: verify.hashed,
          verifyTokenExp: verify.exp,
        },
      });
      await tx.subscription.create({
        data: {
          organizationId: org.id,
          planId: freePlan.id,
          status: "TRIALING",
          trialEndsAt,
        },
      });
      return user;
    });

    // Nobody has proved that this address is theirs, so the email holds none of the
    // text typed at sign-up. The welcome email follows once it is verified (CAL-145).
    void sendNotificationEmail("verifyEmail", email, { verifyUrl: buildVerifyUrl(verify.raw) });

    res.status(201).json({ success: true, userId: user.id });
  } catch (error: any) {
    if (error instanceof SeatLimitExceededError || error?.name === "SeatLimitExceededError") {
      return res.status(402).json({
        error: "seat_limit_exceeded",
        message: error.message,
        current: error.current,
        limit: error.limit,
      });
    }
    serverError(res, error);
  }
});

// LOGIN
router.post("/login", async (req: Request, res: Response) => {
  const { email, password } = req.body;
  // The same answer for every address; bcrypt throws on anything but text.
  if (typeof password !== "string") return res.status(401).json({ error: "Invalid credentials" });

  try {
    const account = normalizeEmail(email);
    if (!loginGuard.take(account, req.ip)) {
      return res.status(429).json({ error: "Too many attempts to sign in. Try again in an hour, or reset your password." });
    }
    const user = await findActiveAccount(email);
    const isValid = await bcrypt.compare(password, user?.password ?? NO_ACCOUNT_HASH);
    if (!user || !isValid) return res.status(401).json({ error: "Invalid credentials" });
    loginGuard.succeeded(account, req.ip);

    if (!user.emailVerified) {
      return res.status(403).json({
        error: "EMAIL_NOT_VERIFIED",
        message: "Please verify your email before signing in.",
      });
    }

    const token = signTenantAccessToken({
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
      tokenVersion: (user as any).tokenVersion ?? 0,
    });

    res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        organizationId: user.organizationId,
      },
    });
  } catch (error) {
    serverError(res, error);
  }
});

/** Never fails: the address is verified by now, whatever happens here. */
async function sendWelcomeEmail(
  user: { email: string; name: string | null; organizationId: string },
  withNames = true,
): Promise<void> {
  try {
    const [org, subscription] = await Promise.all([
      prisma.organization.findUnique({ where: { id: user.organizationId }, select: { name: true } }),
      prisma.subscription.findUnique({
        where: { organizationId: user.organizationId },
        select: { trialEndsAt: true },
      }),
    ]);
    await sendNotificationEmail("welcome", user.email, {
      name: (withNames && user.name) || "",
      orgName: (withNames && org?.name) || "",
      trialEndDate: subscription?.trialEndsAt ?? null,
    });
  } catch (err) {
    console.error("[auth-service] welcome email not sent:", { name: (err as Error)?.name });
  }
}

// VERIFY EMAIL. The link alone proves only that someone opened it: the password
// shows that the account is theirs, not that of a stranger who signed up with
// their address (CAL-161). No GET, which mail scanners and previews follow.
async function handleVerify(rawToken: string, password: string, res: Response) {
  if (!rawToken) return res.status(400).json({ error: "missing token" });
  const hashed = sha256(rawToken);

  const user = await prisma.user.findFirst({ where: { verifyToken: hashed } });
  if (!user) return res.status(400).json({ error: "invalid or expired token" });
  if (user.emailVerified) {
    return res.json({ success: true, alreadyVerified: true, redirect: "/onboarding" });
  }
  if (!user.verifyTokenExp || user.verifyTokenExp < new Date()) {
    return res.status(400).json({ error: "Verification link expired" });
  }
  if (!(await bcrypt.compare(password, user.password))) {
    return res.status(401).json({
      error: "WRONG_PASSWORD",
      message: "That isn't the password of this account. If you didn't choose one, set a new one with \"Forgot password\": that verifies your address too.",
    });
  }
  const { count } = await prisma.user.updateMany({
    where: { id: user.id, emailVerified: false },
    data: { emailVerified: true, verifyToken: null, verifyTokenExp: null },
  });
  // Only the request that verified the address sends it, so a double click sends one.
  if (count === 1) void sendWelcomeEmail(user);
  res.json({ success: true, redirect: "/onboarding" });
}

router.post("/verify-email", async (req: Request, res: Response) => {
  return handleVerify(String(req.body?.token ?? ""), String(req.body?.password ?? ""), res);
});

// RESEND VERIFICATION (public; doesn't reveal whether email exists)
router.post("/resend-verification", async (req: Request, res: Response) => {
  const email = String(req.body?.email ?? "");
  try {
    if (email) {
      const user = await findActiveAccount(email);
      if (user && !user.emailVerified && takeEmailBudget(user.email)) {
        const v = newVerifyToken();
        await prisma.user.update({
          where: { id: user.id },
          data: { verifyToken: v.hashed, verifyTokenExp: v.exp },
        });
        // Not awaited: the time taken would show that the address has an account.
        void sendNotificationEmail("verifyEmail", user.email, {
          verifyUrl: buildVerifyUrl(v.raw),
        });
      }
    }
  } catch (err) {
    console.error("resend-verification error:", (err as Error)?.name, (err as { code?: string })?.code);
  }
  res.json({ ok: true });
});

// AUTHENTICATED RESEND
router.post(
  "/resend-verify",
  requireAuthAllowUnverified,
  async (req: Request, res: Response) => {
    const { userId } = (req as AuthRequest).user!;

    try {
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) return res.status(404).json({ error: "user not found" });
      if (user.emailVerified) {
        return res.json({ ok: true, alreadyVerified: true });
      }
      if (!takeEmailBudget(user.email)) {
        return res.status(429).json({
          error: "RATE_LIMITED",
          message: "We've sent you several emails already. Check your spam folder, or try again in an hour.",
        });
      }

      const v = newVerifyToken();
      await prisma.user.update({
        where: { id: user.id },
        data: { verifyToken: v.hashed, verifyTokenExp: v.exp },
      });

      await sendNotificationEmail("verifyEmail", user.email, {
        verifyUrl: buildVerifyUrl(v.raw),
      });

      res.json({ ok: true });
    } catch (error: any) {
      console.error("resend-verify error:", describeVendorError(error));
      res.status(500).json({ error: "Failed to resend verification" });
    }
  }
);

// FORGOT PASSWORD
const forgotSchema = z.object({ email: z.string().email() });

router.post("/forgot-password", async (req: Request, res: Response) => {
  const parsed = forgotSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.json({ success: true });
  }
  const { email } = parsed.data;

  try {
    const user = await findActiveAccount(email);
    // The same answer as for an unknown address.
    if (!user || !takeResetBudget(user)) {
      return res.json({ success: true });
    }

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 3600_000);

    await prisma.passwordResetToken.create({
      data: { userId: user.id, token: sha256(token), expiresAt, used: false },
    });

    const resetUrl = `${TENANT_APP_ORIGIN}/reset-password?token=${token}`;
    // Not awaited, as above.
    void sendNotificationEmail("passwordReset", user.email, {
      // Until the address is verified, the name may be a stranger's text (CAL-145).
      name: user.emailVerified ? (user.name ?? "") : "",
      resetUrl,
    });

    res.json({ success: true });
  } catch (error) {
    console.error("forgot-password error:", (error as Error)?.name, (error as { code?: string })?.code);
    res.json({ success: true });
  }
});

/** The link was used, or cancelled by another reset, since it was read. */
class ResetLinkUsed extends Error {}

// RESET PASSWORD. It cancels the user's other links. The link came by email and its
// holder has now chosen the password, so the address is verified as well (CAL-162).
const resetSchema = z.object({
  token: z.string().min(1),
  newPassword: z.string(),
});

router.post("/reset-password", async (req: Request, res: Response) => {
  const parsed = resetSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Password must be at least 8 characters." });
  }
  const { token, newPassword } = parsed.data;
  if (rejectWeakPassword(res, newPassword)) return;

  try {
    const record = await prisma.passwordResetToken.findFirst({
      where: { token: sha256(token), used: false, expiresAt: { gt: new Date() } },
    });
    if (!record) {
      return res.status(400).json({ error: "Invalid or expired reset link" });
    }

    const hashed = await bcrypt.hash(newPassword, 10);

    const { user, verified } = await prisma.$transaction(
      async (tx: Pick<typeof prisma, "user" | "passwordResetToken">) => {
        // First, because it locks the user: of two resets at once, the second then
        // finds its link cancelled.
        const user = await tx.user.update({
          // Not for someone removed from their team since the link was sent (CAL-259).
          where: { id: record.userId, deletedAt: null },
          data: { password: hashed, tokenVersion: { increment: 1 } },
        });
        const link = await tx.passwordResetToken.updateMany({
          where: { id: record.id, used: false },
          data: { used: true },
        });
        if (link.count === 0) throw new ResetLinkUsed();
        await tx.passwordResetToken.updateMany({
          where: { userId: record.userId, used: false },
          data: { used: true },
        });
        const { count } = await tx.user.updateMany({
          where: { id: record.userId, emailVerified: false },
          data: { emailVerified: true },
        });
        return { user, verified: count === 1 };
      },
    );
    loginGuard.ownerReset(user.email, req.ip);
    // Without names: a stranger may have typed them at sign-up (CAL-145).
    if (verified) void sendWelcomeEmail(user, false);

    res.json({ success: true });
  } catch (error) {
    if (error instanceof ResetLinkUsed || (error as { code?: string })?.code === "P2025") {
      return res.status(400).json({ error: "Invalid or expired reset link" });
    }
    console.error("reset-password error:", (error as Error)?.name, (error as { code?: string })?.code);
    res.status(500).json({ error: "Failed to reset password" });
  }
});

// ME (session)
router.get("/me", requireAuth, async (req: Request, res: Response) => {
  const { userId, organizationId } = (req as AuthRequest).user!;

  const [user, org] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, role: true, organizationId: true },
    }),
    prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        status: true,
        onboardingStep: true,
        subscription: {
          select: {
            status: true,
            trialEndsAt: true,
            currentPeriodEnd: true,
            plan: { select: { tier: true, name: true } },
          },
        },
      },
    }),
  ]);

  if (!user) return res.status(404).json({ error: "User not found" });

  res.json({
    ...user,
    organization: {
      status: org?.status,
      onboardingStep: org?.onboardingStep ?? "verify_email",
      subscription: org?.subscription ?? null,
    },
  });
});

export default router;
