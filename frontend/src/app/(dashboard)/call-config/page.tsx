import {
  listAvailability,
  listPricing,
  listEscalation,
  listBookings,
  listToolEvents,
  listPromptVariants,
  listCalendarConnections,
  listLocalPresence,
  listCallSignals,
  listShadowRuns,
} from "@/app/actions/call-config";
import AvailabilityTab from "./AvailabilityTab";
import PricingTab from "./PricingTab";
import EscalationTab from "./EscalationTab";
import PromptLabTab from "./PromptLabTab";
import CalendarConnectionsTab from "./CalendarConnectionsTab";
import LocalPresenceTab from "./LocalPresenceTab";
import TranscriptSearch from "./TranscriptSearch";
import CallSignalsTable from "./CallSignalsTable";
import ShadowModePanel from "./ShadowModePanel";

export const dynamic = "force-dynamic";

export default async function CallConfigPage() {
  let availability: any[] = [];
  let pricing: any[] = [];
  let escalation: any[] = [];
  let bookings: any[] = [];
  let toolEvents: any[] = [];
  let prompts: any[] = [];
  let calendars: any[] = [];
  let localNumbers: any[] = [];
  let signals: any[] = [];
  let shadowRuns: any[] = [];
  try {
    const [a, p, e, b, t, pr, c, lp, sg, sh] = await Promise.all([
      listAvailability(),
      listPricing(),
      listEscalation(),
      listBookings(),
      listToolEvents(),
      listPromptVariants(),
      listCalendarConnections(),
      listLocalPresence(),
      listCallSignals(),
      listShadowRuns(),
    ]);
    availability = a.items ?? [];
    pricing = p.items ?? [];
    escalation = e.items ?? [];
    bookings = b.items ?? [];
    toolEvents = t.items ?? [];
    prompts = pr.items ?? [];
    calendars = c.items ?? [];
    localNumbers = lp.items ?? [];
    signals = sg.items ?? [];
    shadowRuns = sh.items ?? [];
  } catch (err) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-500/10 dark:text-red-400">
        {(err as Error).message}
      </div>
    );
  }

  const dows = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold">AI Call Tools</h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
          What the AI can do mid-call: book meetings from your real calendar, quote real prices, send a follow-up email, or escalate to a human.
        </p>
      </div>

      <section>
        <h2 className="text-sm font-semibold mb-2">Calendar Availability</h2>
        <AvailabilityTab initial={availability} />
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Pricing Catalog</h2>
        <PricingTab initial={pricing} />
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Escalation Routes</h2>
        <EscalationTab initial={escalation} />
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Calendar Sync</h2>
        <p className="text-xs text-zinc-500 mb-2">
          Connect Google Calendar or Outlook so the AI books real events on your team&apos;s calendar and never offers slots you&apos;re already busy.
        </p>
        <CalendarConnectionsTab initial={calendars} />
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Local Presence Numbers</h2>
        <p className="text-xs text-zinc-500 mb-2">
          Attach extra dedicated Vapi numbers tagged by area code. The dialer matches the lead&apos;s area code automatically — pickup rates rise sharply when the caller ID looks local.
        </p>
        <LocalPresenceTab initial={localNumbers} />
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Real-time Signals</h2>
        <p className="text-xs text-zinc-500 mb-2">
          Hard-stop keywords end the call + add the prospect to DNC immediately. Objection / sentiment / competitor mentions are logged for coaching.
        </p>
        <CallSignalsTable initial={signals} />
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Transcript Search (RAG)</h2>
        <p className="text-xs text-zinc-500 mb-2">
          Search past call transcripts by meaning. Filter by outcome to learn from your best (or worst) calls. The AI uses the same index mid-call via the <code className="text-xs">find_similar_calls</code> tool.
        </p>
        <TranscriptSearch />
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Shadow Mode — test variants without dialing</h2>
        <p className="text-xs text-zinc-500 mb-2">
          Replays a sample of recent transcripts through a candidate variant via Gemini and estimates the outcome shift. De-risks promoting a new variant to ACTIVE.
        </p>
        <ShadowModePanel variants={prompts} runs={shadowRuns} />
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Prompt Lab — A/B testing</h2>
        <p className="text-xs text-zinc-500 mb-2">
          Run multiple prompt variants per (industry, persona). Set weights for fixed splits or leave at 0 for Thompson-sampled exploration. Winners auto-promote hourly once they have 50+ trials and ≥15% lift.
        </p>
        <PromptLabTab initial={prompts} />
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Recent Bookings</h2>
        {!bookings.length ? (
          <div className="text-sm text-zinc-500">No mid-call bookings yet.</div>
        ) : (
          <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">When</th>
                  <th className="text-left px-3 py-2 font-medium">Status</th>
                  <th className="text-left px-3 py-2 font-medium">Booked by call</th>
                  <th className="text-left px-3 py-2 font-medium">Notes</th>
                </tr>
              </thead>
              <tbody>
                {bookings.slice(0, 30).map((b: any) => (
                  <tr key={b.id} className="border-t border-zinc-200 dark:border-zinc-800">
                    <td className="px-3 py-2 text-xs">{new Date(b.startAt).toLocaleString()}</td>
                    <td className="px-3 py-2">{b.status}</td>
                    <td className="px-3 py-2 text-xs font-mono">{b.bookedByCallId?.slice(0, 16) ?? "—"}</td>
                    <td className="px-3 py-2 text-xs">{b.notes ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Recent Tool Invocations</h2>
        {!toolEvents.length ? (
          <div className="text-sm text-zinc-500">No tool invocations yet.</div>
        ) : (
          <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">When</th>
                  <th className="text-left px-3 py-2 font-medium">Tool</th>
                  <th className="text-left px-3 py-2 font-medium">Args</th>
                  <th className="text-right px-3 py-2 font-medium">ms</th>
                  <th className="text-left px-3 py-2 font-medium">Error</th>
                </tr>
              </thead>
              <tbody>
                {toolEvents.slice(0, 50).map((e: any) => (
                  <tr key={e.id} className="border-t border-zinc-200 dark:border-zinc-800">
                    <td className="px-3 py-2 text-xs">{new Date(e.createdAt).toLocaleString()}</td>
                    <td className="px-3 py-2 font-mono text-xs">{e.toolName}</td>
                    <td className="px-3 py-2 text-xs font-mono break-all">
                      {JSON.stringify(e.argsJson ?? {}).slice(0, 80)}
                    </td>
                    <td className="px-3 py-2 text-right text-xs">{e.durationMs ?? "—"}</td>
                    <td className="px-3 py-2 text-xs text-red-500">{e.errorMessage ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <p className="text-xs text-zinc-500">
        Weekday legend: 1={dows[0]}, 2={dows[1]}, 3={dows[2]}, 4={dows[3]}, 5={dows[4]}, 6={dows[5]}, 7={dows[6]}.
      </p>
    </div>
  );
}
