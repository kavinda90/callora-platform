"use client";

import { useState, useSyncExternalStore } from "react";
import { format } from "date-fns";
import { Button } from "@/components/ui/button";
import { INVALID_PHONE_LABEL, INVALID_PHONE_STYLE } from "@/lib/leadStatus";

interface CallLog {
 id: string;
 summary: string | null;
 transcript: string | null;
 duration: number | null;
 status: string;
}

interface Lead {
 id: string;
 businessName: string;
 phone: string | null;
 status: string;
 interestScore: number;
 calls: CallLog[];
 unknownSince?: string | null;
}

const STATUS_STYLES: Record<string, string> = {
 QUALIFIED: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 ",
 CALLED: "bg-red-50 text-red-500 ring-1 ring-red-200 ",
 DISQUALIFIED: "bg-red-50 text-red-700 ring-1 ring-red-200 ",
 NEW: "bg-ink-100 text-ink-700 ring-1 ring-ink-200 ",
 PENDING_RETRY: "bg-amber-50 text-amber-700 ring-1 ring-amber-200 ",
 PENDING_FOLLOWUP: "bg-violet-50 text-violet-700 ring-1 ring-violet-200 ",
 CALLING: "bg-red-50 text-red-500 ring-1 ring-red-200 ",
 CALL_UNKNOWN: "bg-amber-50 text-amber-700 ring-1 ring-amber-200 ",
 SKIPPED_DUPLICATE: "bg-ink-100 text-ink-700 ring-1 ring-ink-200 ",
 INVALID_PHONE: INVALID_PHONE_STYLE,
};

const STATUS_LABELS: Record<string, string> = {
 CALLING: "Calling",
 CALL_UNKNOWN: "Result unknown: may have been contacted",
 SKIPPED_DUPLICATE: "Skipped: duplicate number",
 INVALID_PHONE: INVALID_PHONE_LABEL,
};

const noSubscribe = () => () => {};

// The viewer's local time. Blank in the server render, which doesn't know their time zone.
export function AttemptTime({ iso }: { iso: string }) {
 const text = useSyncExternalStore(
 noSubscribe,
 () => format(new Date(iso), "MMM d, yyyy, h:mm a"),
 () => null
 );
 if (!text) return null;
 return (
 <time dateTime={iso} className="text-xs text-ink-400">
 Attempted {text}
 </time>
 );
}

export function LeadStatusBadge({ status, unknownSince }: { status: string; unknownSince?: string | null }) {
 return (
 <span className="inline-flex flex-col items-start gap-0.5 flex-shrink-0">
 <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ${
 STATUS_STYLES[status] || STATUS_STYLES.NEW
 }`}>
 {STATUS_LABELS[status] || status}
 </span>
 {status === "CALL_UNKNOWN" && unknownSince && <AttemptTime iso={unknownSince} />}
 </span>
 );
}

export function LeadCallDetails({ leads }: { leads: Lead[] }) {
 const [openId, setOpenId] = useState<string | null>(null);
 const calledLeads = leads.filter((l) => l.calls && l.calls.length > 0);

 if (calledLeads.length === 0) return null;

 return (
 <div className="space-y-4">
 <h2 className="text-sm font-semibold text-ink-900 ">
 Call Details <span className="text-ink-400 font-normal">({calledLeads.length})</span>
 </h2>
 <div className="space-y-2">
 {calledLeads.map((lead) => {
 const call = lead.calls[0];
 const isOpen = openId === lead.id;

 return (
 <div key={lead.id} className="bg-white border border-ink-200 rounded-xl overflow-hidden">
 {/* Row */}
 <Button
 onClick={() => setOpenId(isOpen ? null : lead.id)}
 variant="ghost"
 className="w-full flex items-center justify-between px-5 py-3.5 h-auto text-left gap-4 rounded-none"
 >
 <div className="flex items-center gap-3 min-w-0">
 <div className="min-w-0">
 <div className="text-sm font-medium text-ink-900 truncate">
 {lead.businessName}
 </div>
 <div className="text-xs text-ink-400 mt-0.5 font-mono">{lead.phone}</div>
 </div>
 <LeadStatusBadge status={lead.status} unknownSince={lead.unknownSince} />
 {lead.interestScore > 0 && (
 <span className="text-xs font-semibold text-ink-700 flex-shrink-0">
 {lead.interestScore}/10
 </span>
 )}
 {call.duration != null && (
 <span className="text-xs text-ink-400 flex-shrink-0">
 {call.duration}s
 </span>
 )}
 </div>
 <div className="flex items-center gap-3 flex-shrink-0">
 {call.summary && (
 <p className="text-xs text-ink-400 max-w-xs truncate hidden md:block">
 {call.summary}
 </p>
 )}
 <svg
 className={`w-4 h-4 text-ink-400 transition-transform ${isOpen ? "rotate-180" : ""}`}
 fill="none"
 viewBox="0 0 24 24"
 stroke="currentColor"
 strokeWidth={2}
 >
 <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
 </svg>
 </div>
 </Button>

 {/* Expanded */}
 {isOpen && (
 <div className="border-t border-ink-100 divide-y divide-ink-100 ">
 {call.summary && (
 <div className="px-5 py-4">
 <p className="text-xs font-semibold text-ink-400 uppercase tracking-wide mb-2">Summary</p>
 <p className="text-sm text-ink-700 leading-relaxed">{call.summary}</p>
 </div>
 )}
 <div className="px-5 py-4">
 <p className="text-xs font-semibold text-ink-400 uppercase tracking-wide mb-3">Transcript</p>
 {call.transcript ? (
 <TranscriptView raw={call.transcript} />
 ) : (
 <p className="text-sm text-ink-400 italic">No transcript available.</p>
 )}
 </div>
 </div>
 )}
 </div>
 );
 })}
 </div>
 </div>
 );
}

function TranscriptView({ raw }: { raw: string }) {
 try {
 const parsed = JSON.parse(raw);
 if (Array.isArray(parsed)) {
 return (
 <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
 {parsed.map((turn: any, i: number) => {
 const role = turn.role || turn.speaker || "unknown";
 const text = turn.message || turn.text || turn.content || "";
 const isAgent = role === "assistant" || role === "bot" || role === "agent";

 return (
 <div key={i} className={`flex ${isAgent ? "justify-start" : "justify-end"}`}>
 <div className={`max-w-[75%] rounded-lg px-3.5 py-2.5 text-sm ${
 isAgent
 ? "bg-ink-100 text-ink-900 "
 : "bg-red-500 text-white"
 }`}>
 <span className="block text-[10px] font-semibold mb-1 opacity-60 uppercase tracking-wide">
 {role}
 </span>
 {text}
 </div>
 </div>
 );
 })}
 </div>
 );
 }
 return (
 <pre className="text-sm text-ink-700 whitespace-pre-wrap bg-ink-50 rounded-lg p-3 max-h-80 overflow-y-auto border border-ink-200 ">
 {typeof parsed === "string" ? parsed : JSON.stringify(parsed, null, 2)}
 </pre>
 );
 } catch {
 return (
 <pre className="text-sm text-ink-700 whitespace-pre-wrap bg-ink-50 rounded-lg p-3 max-h-80 overflow-y-auto border border-ink-200 font-sans leading-relaxed">
 {raw}
 </pre>
 );
 }
}
