import { headers } from "next/headers";

/**
 * The visitor's address, to pass on when we call the API for someone who isn't
 * signed in. Without it every visitor looks like this server, which the API's
 * login and sign-up limits let through (CAL-145). Caddy overwrites the header, so
 * a visitor can't choose it.
 */
export async function clientIpHeader(): Promise<Record<string, string>> {
  const forwarded = (await headers()).get("x-forwarded-for");
  return forwarded ? { "X-Forwarded-For": forwarded } : {};
}
