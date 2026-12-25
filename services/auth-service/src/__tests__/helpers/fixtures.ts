import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { db } from "./fakeDb";

export const SECRET = process.env.NEXTAUTH_SECRET as string;
export const STRONG_PASSWORD = "Correct-Horse-9";

export interface SeedOptions {
  email?: string;
  password?: string;
  role?: "ADMIN" | "MEMBER" | "VIEWER";
  emailVerified?: boolean;
  tokenVersion?: number;
  orgStatus?: "TRIAL" | "ACTIVE" | "PAST_DUE" | "SUSPENDED" | "CANCELED";
  orgId?: string;
}

/** Creates an org + user. Cost factor 4 keeps bcrypt fast in tests. */
export async function seedUser(opts: SeedOptions = {}) {
  const org =
    (opts.orgId && db.tables.organization.rows.find((o) => o.id === opts.orgId)) ||
    (await db.prisma.organization.create({
      data: { ...(opts.orgId ? { id: opts.orgId } : {}), name: "Acme", status: opts.orgStatus ?? "ACTIVE" },
    }));
  const password = opts.password ?? STRONG_PASSWORD;
  const user = await db.prisma.user.create({
    data: {
      email: opts.email ?? `user${db.tables.user.rows.length + 1}@acme.test`,
      password: await bcrypt.hash(password, 4),
      name: "Test User",
      role: opts.role ?? "ADMIN",
      organizationId: org.id,
      emailVerified: opts.emailVerified ?? true,
      tokenVersion: opts.tokenVersion ?? 0,
    },
  });
  return { user, org, password };
}

/**
 * Signs a tenant JWT the way login does, or with overrides for negative tests.
 * `claims` replaces any claim; a claim set to `undefined` is left out of the token.
 */
export function tokenFor(
  user: { id: string; organizationId: string; email: string; role: string },
  opts: {
    secret?: string;
    tokenVersion?: number;
    expiresIn?: string | number;
    claims?: Record<string, unknown>;
  } = {}
): string {
  return jwt.sign(
    {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
      tokenVersion: opts.tokenVersion ?? 0,
      ...opts.claims,
    },
    opts.secret ?? SECRET,
    { expiresIn: opts.expiresIn ?? "1h" } as jwt.SignOptions
  );
}
