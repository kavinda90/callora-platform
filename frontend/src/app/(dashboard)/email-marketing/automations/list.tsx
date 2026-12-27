"use client";

import { useRef, useState } from "react";
import { useToast } from "@/components/ui/toast";
import { activateAutomation, getAutomation } from "@/app/actions/email-marketing";
import { TRIGGER_LABELS, UNAVAILABLE_NOTICE, type Trigger } from "./triggers";

/** The server lists no more than this. */
const MAX_SHOWN = 20;

interface Automation {
 id: string;
 name: string;
 trigger: string;
 active: boolean;
 sequence: any[];
 /** Runs that ended with an email that may or may not have gone out. */
 unknownCount?: number;
 /** The addresses of the newest MAX_SHOWN of them, each once. */
 unknownPeople?: string[];
 failedCount?: number;
 /** How many different addresses still have emails to come. */
 partwayCount?: number;
}

/** `null`: the number couldn't be read. */
function turnOffQuestion(count: number | null) {
 const who =
 count === null
 ? "People may be partway through."
 : count === 1
 ? "1 person is partway through."
 : `${count.toLocaleString()} people are partway through.`;
 return `${who} If you turn this off, they won't get the remaining emails, even if you turn it on again. An email being sent right now may still arrive.`;
}

/** Reads the number again: the one on the page may be old. */
async function readPartwayCount(id: string): Promise<number | null> {
 try {
 const automation = await getAutomation(id);
 return typeof automation?.partwayCount === "number" ? automation.partwayCount : null;
 } catch {
 return null;
 }
}

export function AutomationsList({ initial, available }: { initial: Automation[]; available: boolean }) {
 const [items, setItems] = useState(initial);
 const { showToast } = useToast();
 /** Automations being changed, so a second click doesn't ask twice. */
 const changing = useRef(new Set<string>());

 async function onToggle(id: string, active: boolean) {
 if (changing.current.has(id)) return;
 changing.current.add(id);
 try {
 if (!active) {
 const count = await readPartwayCount(id);
 if (count !== 0 && !confirm(turnOffQuestion(count))) return;
 }
 const result = await activateAutomation(id, active);
 if (result.explanation) {
 showToast("error", result.explanation);
 return;
 }
 setItems((prev) =>
 prev.map((a) => (a.id === id ? { ...a, active, partwayCount: active ? a.partwayCount : 0 } : a))
 );
 showToast("success", active ? "Activated" : "Deactivated");
 } catch {
 showToast("error", "We couldn't confirm the change. Reload the page to see whether it's on.");
 } finally {
 changing.current.delete(id);
 }
 }

 const notice = !available && (
 <p className="rounded-xl border border-ink-200 bg-white px-4 py-3 text-sm text-ink-700">
 {UNAVAILABLE_NOTICE}
 </p>
 );

 if (items.length === 0) {
 return (
 <div className="space-y-4">
 {notice}
 <div className="rounded-xl border border-dashed border-ink-200 p-10 text-center text-sm text-ink-500 ">
 No automations yet.
 </div>
 </div>
 );
 }

 return (
 <div className="space-y-4">
 {notice}
 <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
 {items.map((a) => (
 <div
 key={a.id}
 className="bg-white border border-ink-200 rounded-xl p-5"
 >
 <div className="flex items-start justify-between gap-3">
 <div className="min-w-0">
 <h3 className="text-sm font-semibold text-ink-900 truncate">
 {a.name}
 </h3>
 <p className="mt-1 text-xs text-ink-500 ">
 Trigger: {TRIGGER_LABELS[a.trigger as Trigger] ?? a.trigger}
 </p>
 <p className="text-xs text-ink-500 ">
 {Array.isArray(a.sequence) ? a.sequence.length : 0} step
 {Array.isArray(a.sequence) && a.sequence.length === 1 ? "" : "s"}
 </p>
 </div>
 <label
 className={`inline-flex items-center ${available || a.active ? "cursor-pointer" : "cursor-not-allowed"}`}
 >
 <input
 type="checkbox"
 className="sr-only peer"
 checked={a.active}
 disabled={!available && !a.active}
 aria-label={`Turn ${a.name} on or off`}
 onChange={(e) => onToggle(a.id, e.target.checked)}
 />
 <div className="w-9 h-5 bg-ink-200 peer-focus:ring-2 peer-focus:ring-red-500 rounded-full peer peer-checked:bg-red-500 relative after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:bg-white after:rounded-full after:h-4 after:w-4 after:transition peer-checked:after:translate-x-4 peer-disabled:opacity-50" />
 </label>
 </div>
 {(a.partwayCount ?? 0) > 0 && (
 <p className="mt-2 text-xs text-ink-500">
 {a.partwayCount === 1
 ? "1 person is partway through."
 : `${a.partwayCount?.toLocaleString()} people are partway through.`}
 </p>
 )}
 <Problems automation={a} />
 </div>
 ))}
 </div>
 </div>
 );
}

function Problems({ automation }: { automation: Automation }) {
 const unknown = automation.unknownCount ?? 0;
 const people = automation.unknownPeople ?? [];
 const failed = automation.failedCount ?? 0;
 if (unknown <= 0 && failed <= 0) return null;

 return (
 <div className="mt-3 space-y-2 border-t border-ink-100 pt-3 text-sm text-ink-600">
 {unknown > 0 && (
 <div>
 <p>
 {unknown === 1
 ? "We don't know whether 1 email went out. We stopped there and won't send it again."
 : `We don't know whether ${unknown.toLocaleString()} emails went out. We stopped there and won't send them again.`}
 </p>
 {people.length > 0 && (
 <ul className="mt-1 text-xs text-ink-500 break-all">
 {people.map((email, i) => (
 <li key={`${email}-${i}`}>{email}</li>
 ))}
 </ul>
 )}
 {unknown > MAX_SHOWN && <p className="mt-1 text-xs text-ink-500">Only the newest are listed.</p>}
 </div>
 )}
 {failed > 0 && (
 <p>
 {failed === 1
 ? "1 run stopped because of an error."
 : `${failed.toLocaleString()} runs stopped because of an error.`}
 </p>
 )}
 </div>
 );
}
