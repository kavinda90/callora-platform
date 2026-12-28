import { cookies } from "next/headers";

/** As in `shared/src/oauthConnect.ts`. The path is that of the callback, so no other request carries it. */
const COOKIES = {
  ghl: { name: "callora_connect_ghl", path: "/api/ghl-oauth" },
  calendar: { name: "callora_connect_calendar", path: "/api/calendar-oauth" },
} as const;

/**
 * Server actions only. Keeps the key of a connection that is being started in this
 * browser, where scripts can't read it, and returns only the address to go to (CAL-084).
 */
export async function keepConnectKey(kind: keyof typeof COOKIES, started: unknown): Promise<{ authorizeUrl?: string }> {
  const { authorizeUrl, browserKey } = (started ?? {}) as { authorizeUrl?: unknown; browserKey?: unknown };
  if (typeof authorizeUrl !== "string" || typeof browserKey !== "string") return {};
  const { name, path } = COOKIES[kind];
  (await cookies()).set(name, browserKey, {
    path,
    httpOnly: true,
    // Lax: sent when the other product leads the browser back here.
    sameSite: "lax",
    secure: (process.env.NEXTAUTH_URL ?? "").startsWith("https://"),
    maxAge: 15 * 60,
  });
  return { authorizeUrl };
}
