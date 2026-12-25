import { cookies } from "next/headers";
import { redirect } from "next/navigation";

/**
 * What happens when the API says the signed-in user's session is over. (CAL-023)
 *
 * Server only. Callers that catch errors must `unstable_rethrow` first, or the
 * redirect is swallowed.
 */

/** Route handler that removes the session cookie, for code that can't. */
export const SESSION_EXPIRED_PATH = "/session-expired";
export const LOGIN_EXPIRED_PATH = "/login?reason=session-expired";

// The only 401 bodies that mean the token itself is dead: `checkTenantSession`
// in shared/src/auth and the gateway's `tenantAuth`. Any other 401 (a wrong
// password, an internal service token) signs nobody out.
const DEAD_SESSION_ERRORS = new Set([
  "Unauthorized: Token revoked",
  "Unauthorized: Invalid token",
  "Invalid or expired token",
]);

// Both cookie names NextAuth uses, whole or split into chunks.
const SESSION_COOKIE = /^(__Secure-)?next-auth\.session-token(\.\d+)?$/;

/** Only meaningful for a request that carried the session's token. */
export function isDeadSession(status: number, body: unknown): boolean {
  if (status !== 401 || typeof body !== "object" || body === null) return false;
  const { error } = body as { error?: unknown };
  return typeof error === "string" && DEAD_SESSION_ERRORS.has(error);
}

/** `isDeadSession` for a `fetch` response. Leaves the body unread. */
export async function isDeadSessionResponse(res: Response): Promise<boolean> {
  if (res.status !== 401) return false;
  const body: unknown = await res
    .clone()
    .json()
    .catch(() => null);
  return isDeadSession(res.status, body);
}

/** Throws while a server component renders: cookies are read-only there. */
export async function clearSessionCookies(): Promise<void> {
  const jar = await cookies();
  for (const { name } of jar.getAll()) {
    if (!SESSION_COOKIE.test(name)) continue;
    // Not `delete()`: a browser ignores a `__Secure-` cookie without `Secure`.
    jar.set(name, "", {
      path: "/",
      maxAge: 0,
      httpOnly: true,
      sameSite: "lax",
      secure: name.startsWith("__Secure-"),
    });
  }
}

/**
 * Signs the user out and sends them to the login page. A Server Action removes
 * the cookie itself: Next fetches an action's redirect target on the server and
 * would drop the cookie headers of a route handler in between. A render can't
 * set cookies, so it goes through the route handler.
 */
export async function endDeadSession(): Promise<never> {
  let target = LOGIN_EXPIRED_PATH;
  try {
    await clearSessionCookies();
  } catch {
    target = SESSION_EXPIRED_PATH;
  }
  redirect(target);
}

export async function endSessionIfDead(res: Response): Promise<void> {
  if (await isDeadSessionResponse(res)) await endDeadSession();
}
