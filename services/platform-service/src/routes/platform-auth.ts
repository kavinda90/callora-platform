import express, { Request, Response } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma, LoginGuard } from "@callora/shared";
import {
  authenticatePlatform,
  PlatformAuthRequest,
  signPlatformToken,
} from "../middleware/platformAuth.js";
import { writeAudit } from "../lib/audit.js";

const router = express.Router();
// CAL-154. No password reset here: after an attack from many addresses, a restart of
// `edge` lets an operator in from a new address at once.
const loginGuard = new LoginGuard();

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

router.post("/login", async (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input" });
  }
  const { email, password } = parsed.data;

  // However it is typed; as typed first, for one stored with capitals (CAL-160).
  const lower = email.toLowerCase();
  if (!loginGuard.take(lower, req.ip)) {
    return res.status(429).json({ error: "Too many attempts. Try again in an hour." });
  }
  const user =
    (await prisma.platformUser.findUnique({ where: { email } })) ??
    (lower === email ? null : await prisma.platformUser.findUnique({ where: { email: lower } }));
  if (!user) return res.status(401).json({ error: "Invalid credentials" });

  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) return res.status(401).json({ error: "Invalid credentials" });
  loginGuard.succeeded(lower, req.ip);

  const token = signPlatformToken({ id: user.id, email: user.email });

  await writeAudit({
    actorType: "PLATFORM",
    actorId: user.id,
    action: "platform.login",
  });

  res.json({
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      isSuperAdmin: user.isSuperAdmin,
    },
  });
});

router.get("/me", authenticatePlatform, (req: Request, res: Response) => {
  res.json((req as PlatformAuthRequest).platformUser);
});

export default router;
