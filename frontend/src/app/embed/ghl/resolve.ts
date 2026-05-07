/**
 * Wave G3 — embed session resolver.
 *
 * Calls a public crm-service endpoint with the locationId (or signed
 * token) and gets back the org name + recent activity. We don't trust
 * the locationId arbitrarily because anyone could iframe the page;
 * production deployments should pass a JWT signed with
 * `GHL_EMBED_SECRET` instead — verified server-side.
 *
 * For now we accept locationId directly and cap returned data to
 * non-sensitive activity (no transcripts, no PII beyond business name).
 */

const GATEWAY_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";

export async function resolveEmbedSession(args: { locationId?: string; token?: string }) {
  if (!args.locationId && !args.token) throw new Error("missing_locationId_or_token");
  const params = new URLSearchParams();
  if (args.locationId) params.set("locationId", args.locationId);
  if (args.token) params.set("token", args.token);
  const r = await fetch(`${GATEWAY_URL}/api/ghl-embed/resolve?${params.toString()}`, {
    cache: "no-store",
  });
  if (!r.ok) {
    const text = await r.text().catch(() => "");
    throw new Error(`embed_resolve_${r.status}:${text.slice(0, 120)}`);
  }
  return r.json();
}
