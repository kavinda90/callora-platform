"use client";

import { useState, useEffect, useRef } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import {
  PhoneCall,
  MessageSquare,
  Sparkles,
  ClipboardList,
  TriangleAlert,
  X,
} from "lucide-react";
import { startDemoCall, getDemoCall, getDemoHistory } from "@/app/actions/demo";
import type { DemoCallResult, DemoCallLog, DemoCallStart } from "@/app/actions/demo";
import { Button } from "@/components/ui/button";

const schema = z.object({
 phone: z.string().min(7, "Enter a valid phone number"),
 name: z.string().min(1, "Company or client name is required"),
 description: z.string().optional(),
 firstMessage: z.string().optional(),
});
type FormValues = z.infer<typeof schema>;

type CallPhase =
 | "idle"
 | "connecting" // the start request has no answer yet
 | "checking" // the start request failed: asking whether there is a call
 | "calling" // the server says IN_PROGRESS, or wasn't asked yet
 | "done"
 | "refused" // the start was refused, with the server's reason
 | "not_called"
 | "unknown"
 | "not_found" // the start request failed and left no call
 | "stopped" // the server refused to tell the call's state, with its reason
 | "lost"; // no end after TRACK_MS

type StepKey = "connecting" | "calling" | "analyzing" | "done";

/** One press of the button and the questions about its call. */
interface Run {
 stopped: boolean;
 next?: ReturnType<typeof setTimeout>;
 limit?: ReturnType<typeof setTimeout>;
}

const ASK_AGAIN_MS = 5_000;
const TRACK_MS = 16 * 60_000;
// How long after the press a lost start request may still create its call.
const ARRIVAL_MS = 60_000;
// The API's explanation for an id it doesn't know.
const NOT_FOUND = "We found no demo call for this request.";

const BUTTON_LABELS: Record<CallPhase, string> = {
 idle: "Start Demo Call",
 connecting: "Connecting...",
 calling: "Waiting for Result...",
 done: "Start Another Call",
 refused: "Try Again",
 not_called: "Try Again",
 unknown: "Start Another Call",
 not_found: "Try Again",
 stopped: "Start Another Call",
 lost: "Start Another Call",
 checking: "Checking...",
};

const SENTIMENT_COLORS: Record<string, string> = {
 POSITIVE: "bg-emerald-50 text-emerald-700 border border-emerald-200 ",
 NEGATIVE: "bg-red-50 text-red-700 border border-red-200 ",
 NEUTRAL: "bg-ink-100 text-ink-700 border border-ink-200 ",
};

const STATUS_COLORS: Record<string, string> = {
 COMPLETED: "text-emerald-600 ",
 NO_ANSWER: "text-amber-600 ",
 VOICEMAIL: "text-red-500 ",
 FAILED: "text-red-600 ",
};

const STATUS_BG: Record<string, string> = {
 COMPLETED: "bg-emerald-50 border-emerald-200 text-emerald-700 ",
 NO_ANSWER: "bg-amber-50 border-amber-200 text-amber-700 ",
 VOICEMAIL: "bg-red-50 border-red-200 text-red-500 ",
 FAILED: "bg-red-50 border-red-200 text-red-700 ",
};

const TIPS = [
 "Our AI qualifies leads 10x faster than human callers.",
 "Every call is analyzed for sentiment and interest level.",
 "Qualified leads are automatically flagged for follow-up.",
 "The AI adapts its pitch based on the prospect's responses.",
 "Call transcripts are saved for your review anytime.",
];

const STEPS: { key: StepKey; label: string }[] = [
 { key: "connecting", label: "Connecting" },
 { key: "calling", label: "Calling" },
 { key: "analyzing", label: "Analyzing" },
 { key: "done", label: "Complete" },
];

function formatDuration(seconds: number) {
 if (!seconds) return "0s";
 const m = Math.floor(seconds / 60);
 const s = seconds % 60;
 return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function stopRun(run: Run | null) {
 if (!run) return;
 run.stopped = true;
 clearTimeout(run.next);
 clearTimeout(run.limit);
}

/** A version 4 UUID. `crypto.randomUUID` needs a secure context. */
function newCallId() {
 if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
 const bytes = crypto.getRandomValues(new Uint8Array(16));
 bytes[6] = (bytes[6] & 0x0f) | 0x40;
 bytes[8] = (bytes[8] & 0x3f) | 0x80;
 const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
 return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function ScoreRing({ score }: { score: number }) {
 const pct = (score / 10) * 100;
 const color = score >= 7 ? "#22c55e" : score >= 4 ? "#eab308" : "#ef4444";
 const r = 28;
 const circ = 2 * Math.PI * r;
 const dash = (pct / 100) * circ;

 return (
 <div className="relative w-20 h-20 flex items-center justify-center">
 <svg className="absolute inset-0 -rotate-90" width="80" height="80" viewBox="0 0 80 80">
 <circle cx="40" cy="40" r={r} fill="none" stroke="currentColor" className="text-ink-200 " strokeWidth="6" />
 <circle
 cx="40"
 cy="40"
 r={r}
 fill="none"
 stroke={color}
 strokeWidth="6"
 strokeDasharray={`${dash} ${circ}`}
 strokeLinecap="round"
 style={{ transition: "stroke-dasharray 1s ease" }}
 />
 </svg>
 <div className="text-center z-10">
 <span className="text-xl font-bold text-ink-900 ">{score}</span>
 <span className="text-ink-400 text-xs block leading-none">/10</span>
 </div>
 </div>
 );
}

function parseTranscript(transcript: string) {
 return transcript.split("\n").map((line, i) => {
 const lower = line.toLowerCase();
 const isAI = lower.startsWith("ai:") || lower.startsWith("assistant:") || lower.startsWith("agent:");
 const isHuman = lower.startsWith("human:") || lower.startsWith("user:") || lower.startsWith("prospect:") || lower.startsWith("customer:");
 return { line, isAI, isHuman, key: i };
 });
}

export default function DemoPage() {
 const [phase, setPhase] = useState<CallPhase>("idle");
 const [result, setResult] = useState<DemoCallResult | null>(null);
 const [message, setMessage] = useState("");
 const [notice, setNotice] = useState("");
 const [analyzing, setAnalyzing] = useState(false);
 const [gaveUp, setGaveUp] = useState(false); // on the analysis
 const [showTranscript, setShowTranscript] = useState(false);
 const [copied, setCopied] = useState(false);
 const [history, setHistory] = useState<DemoCallLog[] | null>(null);
 const [historyLoading, setHistoryLoading] = useState(true);
 const [elapsed, setElapsed] = useState(0);
 const [tipIndex, setTipIndex] = useState(0);
 const runRef = useRef<Run | null>(null);
 // The id of a start request that left no call, to send again with the same form.
 const resendRef = useRef<{ form: string; id: string } | null>(null);

 const isRunning = phase === "connecting" || phase === "checking" || phase === "calling";

 useEffect(() => {
 getDemoHistory()
 .then(setHistory)
 .catch(() => {})
 .finally(() => setHistoryLoading(false));
 }, []);

 // Stop asking when the page is left.
 useEffect(() => () => stopRun(runRef.current), []);

 useEffect(() => {
 if (!isRunning) return;
 const clock = setInterval(() => setElapsed((e) => e + 1), 1000);
 const tips = setInterval(() => setTipIndex((t) => (t + 1) % TIPS.length), 8000);
 return () => {
 clearInterval(clock);
 clearInterval(tips);
 };
 }, [isRunning]);

 function refreshHistory() {
 getDemoHistory().then(setHistory).catch(() => {});
 }

 /**
 * Asks for the call until it has an end, the next time only after an answer.
 * `lost` is set if the start request failed, so there may be no call.
 */
 function follow(run: Run, id: string, lost?: { form: string; pressedAt: number }) {
 let shown = false;
 let found = !lost;

 function finish(end: CallPhase, text: string) {
 stopRun(run);
 setPhase(end);
 setMessage(text);
 setNotice("");
 refreshHistory();
 }

 async function ask() {
 try {
 const call = await getDemoCall(id);
 if (run.stopped) return;
 if (!("state" in call)) {
 if (!found && call.explanation === NOT_FOUND && lost) {
 // The request may still be on its way.
 if (Date.now() - lost.pressedAt >= ARRIVAL_MS) {
 resendRef.current = { form: lost.form, id };
 return finish("not_found", call.explanation);
 }
 } else if (shown) {
 stopRun(run);
 setGaveUp(true);
 setMessage(call.explanation);
 return;
 } else {
 return finish("stopped", call.explanation);
 }
 } else if (call.state === "DONE") {
 found = true;
 setMessage("");
 setResult(call.result);
 setAnalyzing(call.analyzing);
 setPhase("done");
 setNotice("");
 if (!shown) refreshHistory();
 shown = true;
 if (!call.analyzing) return stopRun(run);
 } else if (!shown) {
 // After DONE, only a newer DONE changes what is shown.
 if (call.state === "NOT_CALLED") return finish("not_called", call.explanation ?? "Nobody was called.");
 if (call.state === "UNKNOWN") {
 return finish("unknown", call.explanation ?? "We couldn't find out how this call ended.");
 }
 if (call.state === "IN_PROGRESS") {
 found = true;
 setPhase("calling");
 setMessage(call.explanation ?? "");
 }
 }
 } catch {
 // Asked again below.
 }
 if (!run.stopped) run.next = setTimeout(() => void ask(), ASK_AGAIN_MS);
 }

 run.limit = setTimeout(() => {
 // The result is already shown; only its analysis is missing.
 if (shown) {
 stopRun(run);
 setGaveUp(true);
 return;
 }
 finish("lost", "We lost track of this call. Look under Recent Demo Calls.");
 }, TRACK_MS);
 void ask();
 }

 const { register, handleSubmit, formState: { errors } } = useForm<FormValues>({ resolver: zodResolver(schema) });

 function reset() {
 stopRun(runRef.current);
 setResult(null);
 setAnalyzing(false);
 setGaveUp(false);
 setShowTranscript(false);
 setMessage("");
 setNotice("");
 }

 async function onSubmit(data: FormValues) {
 const pressedAt = Date.now();
 const form = JSON.stringify([data.phone, data.name, data.description ?? "", data.firstMessage ?? ""]);
 const id = resendRef.current?.form === form ? resendRef.current.id : newCallId();
 resendRef.current = null;
 reset();
 const run: Run = { stopped: false };
 runRef.current = run;
 setPhase("connecting");
 setElapsed(0);

 let start: DemoCallStart;
 try {
 start = await startDemoCall({ ...data, id });
 } catch {
 // A time-out or server error: the call may have started all the same.
 if (run.stopped) return;
 setPhase("checking");
 setMessage("We couldn't confirm that the call started. We're checking.");
 follow(run, id, { form, pressedAt });
 return;
 }
 if (run.stopped) return;
 if ("explanation" in start) {
 setPhase("refused");
 setMessage(start.explanation);
 return;
 }
 setPhase("calling");
 if (start.alreadyRunning) setNotice("A demo call to this number is already running.");
 follow(run, start.id);
 }

 function copyTranscript() {
 if (result?.transcript) {
 navigator.clipboard.writeText(result.transcript);
 setCopied(true);
 setTimeout(() => setCopied(false), 2000);
 }
 }

 const isAnalyzing = phase === "done" && analyzing;
 const isError = phase === "refused" || phase === "not_called" || phase === "not_found" || phase === "stopped";
 // No progress is shown once we stopped waiting for the analysis.
 const currentStep: StepKey | null = isAnalyzing
 ? gaveUp ? null : "analyzing"
 : phase === "checking" ? "connecting"
 : phase === "connecting" || phase === "calling" || phase === "done" ? phase : null;
 const currentStepIndex = STEPS.findIndex((s) => s.key === currentStep);
 const allDone = currentStep === "done";

 const inputCls = "w-full bg-ink-50 border border-ink-200 rounded-lg px-3 py-2.5 text-sm text-ink-900 placeholder:text-ink-400 focus:outline-none focus:border-red-500 transition-colors";

 return (
 <div className="p-6 max-w-5xl mx-auto">
 {/* Header */}
 <div className="mb-8 flex items-start justify-between">
 <div className="flex items-center gap-3">
 <div className="w-9 h-9 bg-red-500 rounded-xl flex items-center justify-center shadow-lg shadow-red-500/30">
 <svg className="w-5 h-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z" />
 </svg>
 </div>
 <div>
 <h1 className="text-xl font-semibold text-ink-900 ">Demo Call</h1>
 <p className="text-ink-500 text-sm">Try the AI calling feature live — enter any phone number and watch it work.</p>
 </div>
 </div>
 <div className="flex items-center gap-2 bg-emerald-50 border border-emerald-200 rounded-full px-3 py-1.5 flex-shrink-0">
 <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
 <span className="text-emerald-700 text-xs font-medium">AI Ready</span>
 </div>
 </div>

 <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
 {/* Left: Form */}
 <div className="bg-white border border-ink-200 rounded-xl p-6">
 <h2 className="text-sm font-semibold text-ink-700 mb-4">Call Details</h2>
 <form onSubmit={(e) => void handleSubmit(onSubmit)(e)} className="space-y-4">
 <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
 <div>
 <label className="block text-xs font-medium text-ink-700 mb-1.5">Phone Number <span className="text-red-500">*</span></label>
 <input {...register("phone")} placeholder="+1 555 000 0000" className={inputCls} />
 {errors.phone && <p className="text-red-500 text-xs mt-1">{errors.phone.message}</p>}
 </div>
 <div>
 <label className="block text-xs font-medium text-ink-700 mb-1.5">Company / Client Name <span className="text-red-500">*</span></label>
 <input {...register("name")} placeholder="Acme Corp" className={inputCls} />
 {errors.name && <p className="text-red-500 text-xs mt-1">{errors.name.message}</p>}
 </div>
 </div>
 <div>
 <label className="block text-xs font-medium text-ink-700 mb-1.5">About (optional)</label>
 <input {...register("description")} placeholder="e.g. Local restaurant, interested in digital marketing" className={inputCls} />
 </div>
 <div>
 <label className="block text-xs font-medium text-ink-700 mb-1.5">Custom Opening Line (optional)</label>
 <input {...register("firstMessage")} placeholder="Hi, is this from [Company Name]?" className={inputCls} />
 <p className="text-ink-400 text-xs mt-1">Leave blank to use the default greeting.</p>
 </div>

 <Button
 type="submit"
 disabled={isRunning}
 size="lg"
 className="w-full"
 >
 {isRunning ? (
 <>
 <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
 <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
 <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
 </svg>
 {BUTTON_LABELS[phase]}
 </>
 ) : (
 <>
 <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z" />
 </svg>
 {BUTTON_LABELS[phase]}
 </>
 )}
 </Button>
 </form>

 {notice && (
 <p role="status" className="mt-4 bg-amber-50 border border-amber-200 rounded-lg p-4 text-amber-700 text-sm">{notice}</p>
 )}
 {message && (
 <div role="alert" className={`mt-4 border rounded-lg p-4 flex gap-3 ${isError ? "bg-red-50 border-red-200 text-red-600" : "bg-amber-50 border-amber-200 text-amber-700"}`}>
 <TriangleAlert className="w-4 h-4 mt-0.5 flex-shrink-0" />
 <p className="text-sm">{message}</p>
 </div>
 )}
 </div>

 {/* Right: status / result / idle */}
 <div className="space-y-6">
 {currentStep && (
 <div className="bg-white border border-ink-200 rounded-xl p-6">
 <h2 className="text-sm font-semibold text-ink-700 mb-5">Call Progress</h2>
 <div className="flex items-center">
 {STEPS.map((step, i) => {
 const stepDone = allDone || currentStepIndex > i;
 const stepActive = currentStepIndex === i && !allDone;
 return (
 <div key={step.key} className="flex items-center flex-1">
 <div className="flex flex-col items-center">
 <div className={`w-8 h-8 rounded-full flex items-center justify-center border-2 transition-all duration-300 ${
 stepDone ? "bg-emerald-500 border-emerald-500"
 : stepActive ? "bg-red-500 border-red-500"
 : "bg-ink-100 border-ink-200 "
 }`}>
 {stepDone ? (
 <svg className="w-4 h-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
 </svg>
 ) : stepActive ? (
 <svg className="w-3.5 h-3.5 text-white animate-spin" fill="none" viewBox="0 0 24 24">
 <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
 <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
 </svg>
 ) : (
 <span className="text-xs text-ink-400 font-medium">{i + 1}</span>
 )}
 </div>
 <span className={`text-xs mt-1.5 font-medium whitespace-nowrap ${
 stepDone ? "text-emerald-600 " : stepActive ? "text-red-500 " : "text-ink-400 "
 }`}>{step.label}</span>
 </div>
 {i < STEPS.length - 1 && (
 <div className={`h-0.5 flex-1 mb-5 mx-1 rounded transition-all duration-500 ${
 currentStepIndex > i || allDone ? "bg-emerald-500" : "bg-ink-200 "
 }`} />
 )}
 </div>
 );
 })}
 </div>

 {isRunning && (
 <div className="mt-6 flex flex-col items-center py-4">
 <div className="relative mb-4">
 <div className="absolute inset-0 rounded-full border-2 border-red-400/30 animate-ping" />
 <div className="w-16 h-16 rounded-full bg-red-50 border-2 border-red-200 flex items-center justify-center relative">
 <svg className="w-7 h-7 text-red-500 " fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z" />
 </svg>
 </div>
 </div>
 <p className="text-ink-900 font-bold text-2xl tabular-nums">{formatDuration(elapsed)}</p>
 <p className="text-ink-400 text-xs mt-1 mb-5">{phase === "connecting" ? "Starting the call" : phase === "checking" ? "Checking whether the call started" : "Waiting for the call's result"}</p>
 <div className="w-full bg-red-50 border border-red-100 rounded-lg px-4 py-3 text-center min-h-[52px] flex items-center justify-center">
 <p className="text-red-500 text-xs italic">{TIPS[tipIndex]}</p>
 </div>
 </div>
 )}

 </div>
 )}

 {result && phase === "done" && (
 <div className="relative bg-white border border-ink-200 rounded-xl overflow-hidden">
 <Button
 type="button"
 onClick={() => {
 reset();
 setPhase("idle");
 }}
 aria-label="Close result"
 variant="ghost"
 size="icon"
 className="absolute right-3 top-3 z-10 h-7 w-7 rounded-full"
 >
 <X className="h-4 w-4" />
 </Button>
 {!analyzing && result.analysis.isQualified && (
 <div className="bg-emerald-50 border-b border-emerald-100 px-6 py-3 flex items-center gap-2">
 <svg className="w-4 h-4 text-emerald-600 " fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4M7.835 4.697a3.42 3.42 0 001.946-.806 3.42 3.42 0 014.438 0 3.42 3.42 0 001.946.806 3.42 3.42 0 013.138 3.138 3.42 3.42 0 00.806 1.946 3.42 3.42 0 010 4.438 3.42 3.42 0 00-.806 1.946 3.42 3.42 0 01-3.138 3.138 3.42 3.42 0 00-1.946.806 3.42 3.42 0 01-4.438 0 3.42 3.42 0 00-1.946-.806 3.42 3.42 0 01-3.138-3.138 3.42 3.42 0 00-.806-1.946 3.42 3.42 0 010-4.438 3.42 3.42 0 00.806-1.946 3.42 3.42 0 013.138-3.138z" />
 </svg>
 <span className="text-emerald-700 text-sm font-semibold">Qualified Lead Detected</span>
 </div>
 )}
 <div className="p-6 space-y-5">
 <div className="flex items-center justify-between">
 <span className={`text-xs font-semibold px-3 py-1 rounded-full border ${STATUS_BG[result.status] || "bg-ink-100 text-ink-700 border-ink-200"}`}>
 {result.status.replace("_", " ")}
 </span>
 {!analyzing && (
 <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${SENTIMENT_COLORS[result.analysis.sentiment]}`}>
 {result.analysis.sentiment}
 </span>
 )}
 </div>

 <div className={`grid gap-3 items-center ${analyzing ? "grid-cols-2" : "grid-cols-3"}`}>
 <div className="bg-ink-50 rounded-xl p-3 text-center">
 <p className="text-ink-500 text-xs mb-1">Duration</p>
 <p className="text-ink-900 font-semibold text-sm">{formatDuration(result.durationSeconds)}</p>
 </div>
 {!analyzing && (
 <div className="bg-ink-50 rounded-xl p-3 flex flex-col items-center">
 <p className="text-ink-500 text-xs mb-2">Interest</p>
 <ScoreRing score={result.analysis.interestScore} />
 </div>
 )}
 <div className="bg-ink-50 rounded-xl p-3 text-center">
 <p className="text-ink-500 text-xs mb-1">Cost</p>
 <p className="text-ink-900 font-semibold text-sm">
 {result.cost != null ? `$${result.cost.toFixed(4)}` : "—"}
 </p>
 </div>
 </div>

 {analyzing && (
 <p role="status" className="text-ink-500 text-sm">The analysis of this conversation isn&apos;t ready yet.</p>
 )}

 {!analyzing && result.analysis.summary && (
 <div className="border-l-2 border-red-400 pl-4">
 <p className="text-ink-500 text-xs font-medium uppercase tracking-wide mb-1.5">Summary</p>
 <p className="text-ink-700 text-sm leading-relaxed">{result.analysis.summary}</p>
 </div>
 )}
 {!analyzing && result.analysis.nextSteps && (
 <div className="border-l-2 border-red-400 pl-4">
 <p className="text-ink-500 text-xs font-medium uppercase tracking-wide mb-1.5">Next Steps</p>
 <p className="text-ink-700 text-sm leading-relaxed">{result.analysis.nextSteps}</p>
 </div>
 )}

 {result.transcript && (
 <div>
 <div className="flex items-center gap-3 mb-2">
 <Button onClick={() => setShowTranscript((v) => !v)} variant="link" size="sm" className="h-auto p-0">
 <svg className={`w-3.5 h-3.5 transition-transform ${showTranscript ? "rotate-90" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
 </svg>
 {showTranscript ? "Hide Transcript" : "View Full Transcript"}
 </Button>
 {showTranscript && (
 <Button onClick={copyTranscript} variant="ghost" size="sm" className="h-auto p-0 text-ink-400 hover:text-ink-700">
 {copied ? "Copied!" : "Copy"}
 </Button>
 )}
 </div>
 {showTranscript && (
 <div className="bg-ink-50 rounded-xl p-4 max-h-64 overflow-y-auto space-y-1.5">
 {parseTranscript(result.transcript).map(({ line, isAI, isHuman, key }) => (
 <div key={key} className={`text-xs leading-relaxed ${
 isAI ? "text-red-500 " : isHuman ? "text-emerald-600 " : "text-ink-500 "
 }`}>{line}</div>
 ))}
 </div>
 )}
 </div>
 )}
 </div>
 </div>
 )}

 {phase === "idle" && (
 <div className="bg-white border border-ink-200 rounded-xl p-6">
 <h2 className="text-sm font-semibold text-ink-700 mb-4">What happens?</h2>
 <div className="space-y-3">
 {[
 { Icon: PhoneCall, text: "Our AI connects and calls the number in seconds" },
 { Icon: MessageSquare, text: "It introduces itself and qualifies the lead naturally" },
 { Icon: Sparkles, text: "Gemini AI analyzes the conversation for intent and sentiment" },
 { Icon: ClipboardList, text: "You get a full transcript and qualification summary" },
 ].map(({ Icon, text }, i) => (
 <div key={i} className="flex items-start gap-3">
 <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-red-50 text-red-500">
 <Icon className="h-4 w-4" />
 </div>
 <p className="text-ink-500 text-sm leading-relaxed pt-1">{text}</p>
 </div>
 ))}
 </div>
 </div>
 )}
 </div>
 </div>

 {/* History */}
 <div className="mt-6 bg-white border border-ink-200 rounded-xl p-6">
 <h2 className="text-sm font-semibold text-ink-900 mb-4">Recent Demo Calls</h2>
 {historyLoading && (
 <div className="space-y-2">
 {[1, 2, 3].map((n) => (
 <div key={n} className="h-14 bg-ink-100 rounded-lg animate-pulse" />
 ))}
 </div>
 )}
 {!historyLoading && history === null && (
 <p className="text-red-600 text-sm text-center py-6">We couldn&apos;t load your recent demo calls. Reload the page to see them.</p>
 )}
 {!historyLoading && history !== null && history.length === 0 && (
 <p className="text-ink-400 text-sm text-center py-6">No demo calls yet. Start one above!</p>
 )}
 {!historyLoading && history && history.length > 0 && (
 <div className="space-y-2">
 {history.map((log) => (
 <div key={log.id} className="flex items-center justify-between p-3 bg-ink-50 rounded-xl hover:bg-ink-100 transition-colors">
 <div className="flex items-center gap-3">
 <div className={`w-8 h-8 rounded-full flex items-center justify-center ${
 log.status === "COMPLETED" ? "bg-emerald-50 " : "bg-ink-100 "
 }`}>
 <svg className={`w-4 h-4 ${STATUS_COLORS[log.status] || "text-ink-400"}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z" />
 </svg>
 </div>
 <div>
 <p className="text-ink-900 text-sm font-medium">{log.lead.businessName}</p>
 <p className="text-ink-400 text-xs">{log.lead.phone} · {formatDuration(log.duration)}</p>
 </div>
 </div>
 <div className="text-right">
 <p className={`text-xs font-medium ${STATUS_COLORS[log.status] || "text-ink-400"}`}>{log.status.replace("_", " ")}</p>
 <p className="text-ink-400 text-xs">{new Date(log.createdAt).toLocaleDateString()}</p>
 </div>
 </div>
 ))}
 </div>
 )}
 </div>
 </div>
 );
}
