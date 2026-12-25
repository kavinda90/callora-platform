import { unstable_rethrow } from "next/navigation";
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
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";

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
    unstable_rethrow(err);
    return (
      <div className="p-6">
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {(err as Error).message}
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      {/* Hero */}
      <div>
        <h1 className="text-2xl font-semibold text-ink-900">AI Call Tools</h1>
        <p className="text-sm text-ink-500 mt-1">
          Configure what your AI can do mid-call — book meetings, quote pricing, escalate to a human — and tune its behavior with prompt A/B testing.
        </p>
      </div>

      <Tabs defaultValue="calendar" className="space-y-4">
        <TabsList className="grid w-full grid-cols-2 sm:grid-cols-5 h-auto">
          <TabsTrigger value="calendar">Calendar</TabsTrigger>
          <TabsTrigger value="pricing">Pricing & Escalation</TabsTrigger>
          <TabsTrigger value="numbers">Phone Numbers</TabsTrigger>
          <TabsTrigger value="ai">AI Behavior</TabsTrigger>
          <TabsTrigger value="insights">Insights</TabsTrigger>
        </TabsList>

        {/* ───── Calendar ───── */}
        <TabsContent value="calendar" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Available time slots</CardTitle>
              <CardDescription>
                Weekly hours the AI can book during. The AI will never offer a slot outside these windows.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <AvailabilityTab initial={availability} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Calendar sync</CardTitle>
              <CardDescription>
                Connect Google Calendar or Outlook so the AI books real events on your team&apos;s calendar and never offers slots you&apos;re already busy.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <CalendarConnectionsTab initial={calendars} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Recent mid-call bookings</CardTitle>
              <CardDescription>
                Meetings the AI booked during a live call.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {!bookings.length ? (
                <p className="text-sm text-ink-500">No mid-call bookings yet.</p>
              ) : (
                <div className="rounded-lg border border-ink-200 overflow-hidden">
                  <table className="w-full text-sm">
                    <thead className="bg-ink-50 text-ink-500">
                      <tr>
                        <th className="text-left px-3 py-2 font-medium">When</th>
                        <th className="text-left px-3 py-2 font-medium">Status</th>
                        <th className="text-left px-3 py-2 font-medium">Booked by call</th>
                        <th className="text-left px-3 py-2 font-medium">Notes</th>
                      </tr>
                    </thead>
                    <tbody>
                      {bookings.slice(0, 30).map((b: any) => (
                        <tr key={b.id} className="border-t border-ink-200">
                          <td className="px-3 py-2 text-xs">{new Date(b.startAt).toLocaleString()}</td>
                          <td className="px-3 py-2 text-xs">{b.status}</td>
                          <td className="px-3 py-2 text-xs font-mono">{b.bookedByCallId?.slice(0, 16) ?? "—"}</td>
                          <td className="px-3 py-2 text-xs">{b.notes ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ───── Pricing & Escalation ───── */}
        <TabsContent value="pricing" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Pricing catalog</CardTitle>
              <CardDescription>
                Products / services the AI can quote real prices for. Without this list, the AI refuses to talk numbers.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <PricingTab initial={pricing} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Escalation routes</CardTitle>
              <CardDescription>
                Warm-transfer destinations. When the prospect asks for a human, the AI hands off here.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <EscalationTab initial={escalation} />
            </CardContent>
          </Card>
        </TabsContent>

        {/* ───── Phone Numbers ───── */}
        <TabsContent value="numbers" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Local presence pool</CardTitle>
              <CardDescription>
                Attach extra dedicated Vapi numbers tagged by area code. The dialer matches the lead&apos;s area code automatically — pickup rates rise sharply when the caller ID looks local.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <LocalPresenceTab initial={localNumbers} />
            </CardContent>
          </Card>
        </TabsContent>

        {/* ───── AI Behavior ───── */}
        <TabsContent value="ai" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Prompt Lab — A/B testing</CardTitle>
              <CardDescription>
                Run multiple prompt variants per (industry, persona). Set weights for fixed splits or leave at 0 for Thompson-sampled exploration. Winners auto-promote hourly once they have 50+ trials and ≥15% lift.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <PromptLabTab initial={prompts} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Shadow Mode</CardTitle>
              <CardDescription>
                Test variants without dialing. Replays a sample of recent transcripts through a candidate variant via Gemini and estimates the outcome shift. De-risks promoting a new variant to ACTIVE.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ShadowModePanel variants={prompts} runs={shadowRuns} />
            </CardContent>
          </Card>
        </TabsContent>

        {/* ───── Insights ───── */}
        <TabsContent value="insights" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Real-time signals</CardTitle>
              <CardDescription>
                Hard-stop keywords end the call + add the prospect to DNC immediately. Objection / sentiment / competitor mentions are logged for coaching.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <CallSignalsTable initial={signals} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Transcript search (RAG)</CardTitle>
              <CardDescription>
                Search past call transcripts by meaning. Filter by outcome to learn from your best (or worst) calls. The AI uses the same index mid-call via the <code className="rounded bg-ink-100 px-1 py-0.5 text-[11px] font-mono">find_similar_calls</code> tool.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <TranscriptSearch />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Recent tool invocations</CardTitle>
              <CardDescription>
                Every server-tool call the AI fires mid-call — useful for debugging when something didn&apos;t happen.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {!toolEvents.length ? (
                <p className="text-sm text-ink-500">No tool invocations yet.</p>
              ) : (
                <div className="rounded-lg border border-ink-200 overflow-hidden">
                  <table className="w-full text-sm">
                    <thead className="bg-ink-50 text-ink-500">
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
                        <tr key={e.id} className="border-t border-ink-200">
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
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
