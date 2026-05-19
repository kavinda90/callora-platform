"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
 createLocalPresence,
 updateLocalPresence,
 deleteLocalPresence,
} from "@/app/actions/call-config";
import { Button } from "@/components/ui/button";

interface LocalNum {
 id: string;
 vapiPhoneNumberId: string;
 e164: string;
 areaCode: string;
 state: string | null;
 status: string;
 callsLast30d: number;
 lastUsedAt: string | null;
}

export default function LocalPresenceTab({ initial }: { initial: LocalNum[] }) {
 const router = useRouter();
 const [pending, start] = useTransition();
 const [vapiId, setVapiId] = useState("");
 const [e164, setE164] = useState("");
 const [areaCode, setAreaCode] = useState("");
 const [state, setState] = useState("");
 const [error, setError] = useState<string | null>(null);

 function onAdd(e: React.FormEvent) {
 e.preventDefault();
 setError(null);
 start(async () => {
 try {
 await createLocalPresence({
 vapiPhoneNumberId: vapiId.trim(),
 e164: e164.trim(),
 areaCode: areaCode.trim(),
 state: state.trim() || null,
 });
 setVapiId(""); setE164(""); setAreaCode(""); setState("");
 router.refresh();
 } catch (err) {
 setError((err as Error).message);
 }
 });
 }

 return (
 <div className="space-y-3">
 {!initial.length ? (
 <div className="text-sm text-zinc-500">No local-presence numbers — calls always use your primary number.</div>
 ) : (
 <ul className="rounded-lg border border-zinc-200 divide-y divide-zinc-200 ">
 {initial.map((n) => (
 <li key={n.id} className="px-3 py-2 text-sm flex items-center justify-between">
 <div>
 <span className="font-mono">{n.e164}</span>
 <span className="ml-2 text-xs text-zinc-500">area {n.areaCode}{n.state ? ` · ${n.state}` : ""}</span>
 <span className={`ml-2 px-1.5 py-0.5 rounded text-xs ${n.status === "ACTIVE" ? "bg-emerald-100 text-emerald-700 " : "bg-amber-100 text-amber-700"}`}>{n.status}</span>
 <span className="ml-2 text-xs text-zinc-500">{n.callsLast30d} calls/30d</span>
 </div>
 <div className="flex gap-2 text-xs">
 {n.status === "ACTIVE" ? (
 <Button onClick={() => start(async () => { await updateLocalPresence(n.id, { status: "PAUSED" }); router.refresh(); })} disabled={pending} variant="link" size="sm" className="h-auto p-0 text-amber-600">Pause</Button>
 ) : (
 <Button onClick={() => start(async () => { await updateLocalPresence(n.id, { status: "ACTIVE" }); router.refresh(); })} disabled={pending} variant="link" size="sm" className="h-auto p-0 text-emerald-600">Activate</Button>
 )}
 <Button onClick={() => start(async () => { await deleteLocalPresence(n.id); router.refresh(); })} disabled={pending} variant="link" size="sm" className="h-auto p-0 text-red-500">Remove</Button>
 </div>
 </li>
 ))}
 </ul>
 )}
 <form onSubmit={onAdd} className="rounded-lg border border-zinc-200 p-3 grid grid-cols-5 gap-2 items-end">
 <label className="text-sm col-span-2"><span>Vapi phone number ID</span><input value={vapiId} onChange={(e) => setVapiId(e.target.value)} required placeholder="ph_..." className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1 font-mono text-xs" /></label>
 <label className="text-sm"><span>E.164</span><input value={e164} onChange={(e) => setE164(e.target.value)} required placeholder="+14155550100" className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1 font-mono" /></label>
 <label className="text-sm"><span>Area code</span><input value={areaCode} onChange={(e) => setAreaCode(e.target.value)} required placeholder="415" className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1 font-mono" /></label>
 <label className="text-sm"><span>State</span><input value={state} onChange={(e) => setState(e.target.value)} placeholder="CA" className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1 font-mono" /></label>
 <Button type="submit" disabled={pending} size="sm" className="col-span-5 mt-2">
 {pending ? "Adding…" : "Attach Number"}
 </Button>
 {error && <div className="col-span-5 text-xs text-red-500">{error}</div>}
 </form>
 </div>
 );
}
