import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { endSessionIfDead } from "@/lib/deadSession";

const API_URL = process.env.API_URL || "http://backend:4000/api";

/**
 * Server only: for server actions and server components, never a client component.
 * A GET with the customer's own login, through the gateway. Null when signed out or
 * refused. Ends a dead session by redirecting, so callers must `unstable_rethrow`.
 */
export async function tenantGet(path: string): Promise<Record<string, unknown> | null> {
  const session = await getServerSession(authOptions);
  const token = session?.user?.accessToken;
  if (!token) return null;
  const res = await fetch(`${API_URL}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  await endSessionIfDead(res);
  if (!res.ok) return null;
  const data: unknown = await res.json();
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
}
