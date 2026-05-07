/**
 * Wave G3 — Native GHL iframe embed.
 *
 * GHL agencies install Callora as a marketplace app + add a "Custom
 * Menu Link" pointing at https://<frontend>/embed/ghl. GHL renders this
 * page inside an iframe in their sidebar. The marketplace passes the
 * locationId + userId via query string OR a signed JWT; we resolve that
 * to a Callora org and render a stripped-down dashboard tailored for
 * in-GHL use.
 *
 * No NextAuth session is assumed — the page is intentionally read-only
 * (recent calls + bookings) so agencies can confirm Callora is working
 * without leaving GHL.
 */

import { headers } from "next/headers";
import { resolveEmbedSession } from "./resolve";

export const dynamic = "force-dynamic";

interface EmbedSession {
  orgName: string;
  ghlLocationId: string;
  recentCalls: Array<{ id: string; createdAt: string; duration: number; status: string; businessName: string }>;
  recentBookings: Array<{ id: string; startAt: string; status: string; notes: string | null }>;
  syncErrors: number;
}

export default async function GhlEmbedPage({ searchParams }: { searchParams: { locationId?: string; token?: string } }) {
  const h = headers();
  const ua = h.get("user-agent") ?? "";
  let session: EmbedSession | null = null;
  let error: string | null = null;
  try {
    session = await resolveEmbedSession({ locationId: searchParams.locationId, token: searchParams.token });
  } catch (err) {
    error = (err as Error).message;
  }

  if (error || !session) {
    return (
      <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 p-6 font-sans">
        <h1 className="text-lg font-semibold text-red-600">Callora is not connected to this GoHighLevel location.</h1>
        <p className="text-sm text-zinc-500 mt-2">
          Ask the agency owner to install Callora from the GoHighLevel marketplace and complete the OAuth handshake first.
        </p>
        {error && <pre className="text-xs text-red-500 mt-4">{error}</pre>}
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 p-6 font-sans space-y-6">
      <header className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">{session.orgName}</h1>
          <p className="text-xs text-zinc-500">GHL location {session.ghlLocationId} · {ua.includes("HighLevel") ? "embedded" : "standalone"}</p>
        </div>
        {session.syncErrors > 0 && (
          <span className="px-2 py-1 rounded bg-red-100 text-red-700 text-xs">{session.syncErrors} sync errors today</span>
        )}
      </header>

      <section>
        <h2 className="text-sm font-semibold mb-2">Recent calls</h2>
        {!session.recentCalls.length ? (
          <div className="text-xs text-zinc-500">No calls yet.</div>
        ) : (
          <ul className="rounded-lg border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800">
            {session.recentCalls.map((c) => (
              <li key={c.id} className="px-3 py-2 text-sm flex items-center justify-between">
                <div>
                  <span className="font-medium">{c.businessName}</span>
                  <span className="ml-2 text-xs text-zinc-500">{new Date(c.createdAt).toLocaleString()}</span>
                </div>
                <div className="text-xs text-zinc-500">
                  <span className="px-1.5 py-0.5 rounded bg-zinc-200 dark:bg-zinc-800">{c.status}</span>
                  <span className="ml-2">{Math.round(c.duration / 60)}m</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Upcoming bookings (set by AI)</h2>
        {!session.recentBookings.length ? (
          <div className="text-xs text-zinc-500">No bookings yet.</div>
        ) : (
          <ul className="rounded-lg border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800">
            {session.recentBookings.map((b) => (
              <li key={b.id} className="px-3 py-2 text-sm flex items-center justify-between">
                <div>
                  <span className="font-medium">{new Date(b.startAt).toLocaleString()}</span>
                  {b.notes && <span className="ml-2 text-xs text-zinc-500">{b.notes.slice(0, 80)}</span>}
                </div>
                <span className="px-1.5 py-0.5 rounded text-xs bg-emerald-100 text-emerald-700">{b.status}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <p className="text-[10px] text-zinc-400">
        Powered by Callora · For full controls open Callora in a new tab.
      </p>
    </div>
  );
}
