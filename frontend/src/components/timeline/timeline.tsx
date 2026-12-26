"use client";

import { format } from "date-fns";
import {
 MdPhone,
 MdNoteAlt,
 MdCheckCircle,
 MdSwapHoriz,
 MdMail,
} from "react-icons/md";
import { callStatusText } from "@/lib/leadStatus";

export type TimelineEvent = {
 type: "CALL" | "NOTE" | "TASK_COMPLETED" | "DEAL_STAGE_CHANGE" | "EMAIL_SENT";
 at: string;
 sourceId: string;
 payload: Record<string, any>;
};

const ICONS = {
 CALL: { Icon: MdPhone, color: "text-red-500" },
 NOTE: { Icon: MdNoteAlt, color: "text-ink-500" },
 TASK_COMPLETED: { Icon: MdCheckCircle, color: "text-emerald-600" },
 DEAL_STAGE_CHANGE: { Icon: MdSwapHoriz, color: "text-orange-500" },
 EMAIL_SENT: { Icon: MdMail, color: "text-red-500" },
} as const;

export function Timeline({ events }: { events: TimelineEvent[] }) {
 if (!events?.length) {
 return (
 <p className="text-sm text-ink-500 ">No activity yet.</p>
 );
 }
 return (
 <ol className="relative space-y-4 border-l border-ink-200 pl-6 ">
 {events.map((e) => {
 const { Icon, color } = ICONS[e.type] ?? ICONS.NOTE;
 return (
 <li key={`${e.type}-${e.sourceId}`} className="relative">
 <span className="absolute -left-9 mt-0.5 flex h-6 w-6 items-center justify-center rounded-full bg-white ring-2 ring-ink-200 ">
 <Icon className={`h-3.5 w-3.5 ${color}`} />
 </span>
 <div className="rounded-lg border border-ink-200 bg-white p-3 text-sm ">
 <div className="flex items-baseline justify-between gap-2">
 <p className="text-xs font-semibold uppercase tracking-wide text-ink-500 ">
 {e.type.replace("_", " ").toLowerCase()}
 </p>
 <p className="text-xs text-ink-400 ">
 {format(new Date(e.at), "MMM d, yyyy h:mm a")}
 </p>
 </div>
 <TimelineBody event={e} />
 </div>
 </li>
 );
 })}
 </ol>
 );
}

function TimelineBody({ event }: { event: TimelineEvent }) {
 const p = event.payload || {};
 switch (event.type) {
 case "CALL":
 return (
 <p className="mt-1 text-ink-700 ">
 {p.summary || `${callStatusText(p.status)} · ${p.duration || 0}s`}
 </p>
 );
 case "NOTE":
 return (
 <p className="mt-1 whitespace-pre-wrap text-ink-700 ">
 {p.content}
 </p>
 );
 case "TASK_COMPLETED":
 return (
 <p className="mt-1 text-ink-700 ">{p.title}</p>
 );
 case "DEAL_STAGE_CHANGE":
 return (
 <p className="mt-1 text-ink-700 ">
 {p.fromStage ? `${p.fromStage} → ${p.toStage}` : `Created at ${p.toStage}`}
 {p.reason ? ` (${p.reason})` : ""}
 </p>
 );
 case "EMAIL_SENT":
 return (
 <p className="mt-1 text-ink-700 ">
 {p.subject} <span className="text-ink-400">· {p.status}</span>
 </p>
 );
 default:
 return null;
 }
}
