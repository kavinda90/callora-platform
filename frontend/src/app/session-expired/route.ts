import { redirect } from "next/navigation";
import { clearSessionCookies, LOGIN_EXPIRED_PATH } from "@/lib/deadSession";

/**
 * Removes the session cookie and shows the login page. (CAL-023)
 *
 * Another site can link here, so the worst it can do is sign someone out: the
 * destination is fixed and nothing from the request is used in it. Kept outside
 * `/api/`, which Caddy sends to the gateway.
 */
export async function GET() {
  await clearSessionCookies();
  redirect(LOGIN_EXPIRED_PATH);
}
