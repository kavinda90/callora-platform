/**
 * Global test setup for auth-service (vitest `setupFiles`).
 *
 * - @callora/shared is replaced by the in-memory fake Prisma, but the token signer,
 *   session check and password policy are the REAL implementations from shared/src/auth, so the
 *   tests check production rules rather than copies.
 * - Global fetch (used by the routes to call notification-service) is stubbed and
 *   every outgoing email is captured in `sentEmails`.
 */
import { beforeEach, vi } from "vitest";
import { db } from "./fakeDb";
import { resetEmailBudgets } from "../../lib/emailBudget";
import { loginGuard } from "../../lib/loginGuard";

vi.mock("@callora/shared", async () => {
  // Real token signer + password policy from shared/src/auth (depends only on jsonwebtoken).
  type SharedAuth = Pick<
    typeof import("@callora/shared"),
    "signTenantAccessToken" | "passwordChecks" | "isStrongPassword" | "checkTenantSession" | "LoginGuard"
  >;
  const auth = await vi.importActual<SharedAuth>("../../../../../shared/src/auth/index.ts");
  const { db: fake } = await import("./fakeDb");
  class SeatLimitExceededError extends Error {
    name = "SeatLimitExceededError";
  }
  return {
    internalHeaders: (await vi.importActual<Pick<typeof import("@callora/shared"), "internalHeaders">>("../../../../../shared/src/internal")).internalHeaders,
    describeVendorError: (await vi.importActual<Pick<typeof import("@callora/shared"), "describeVendorError">>("../../../../../shared/src/observability/vendorError")).describeVendorError,
    prisma: fake.prisma,
    signTenantAccessToken: auth.signTenantAccessToken,
    checkTenantSession: auth.checkTenantSession,
    trialEnded: (await vi.importActual<Pick<typeof import("@callora/shared"), "trialEnded">>("../../../../../shared/src/quota/trial")).trialEnded,
    LoginGuard: auth.LoginGuard,
    passwordChecks: auth.passwordChecks,
    isStrongPassword: auth.isStrongPassword,
    assertSeatAvailableForLimit: vi.fn(async () => undefined),
    // The seat limit itself is tested in tests/seat-limit.test.ts and on the real database.
    assertSeatAvailable: vi.fn(async () => undefined),
    ORG_STATE: { select: { status: true, gdprDeletedAt: true } },
    isBlocked: (org: { status: string; gdprDeletedAt: Date | null }) =>
      Boolean(org.gdprDeletedAt) || ["PAST_DUE", "SUSPENDED", "CANCELED"].includes(org.status),
    SeatLimitExceededError,
  };
});

export interface SentEmail {
  template: string;
  to: string;
  data: Record<string, any>;
}
export const sentEmails: SentEmail[] = [];

beforeEach(() => {
  db.reset();
  resetEmailBudgets();
  loginGuard.reset();
  sentEmails.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { body?: string }) => {
      if (String(url).includes("/internal/send-email") && init?.body) {
        sentEmails.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    })
  );
});
