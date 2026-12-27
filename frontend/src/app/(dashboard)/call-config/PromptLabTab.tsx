"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
 createPromptVariant,
 updatePromptVariant,
 deletePromptVariant,
} from "@/app/actions/call-config";
import { Button } from "@/components/ui/button";

interface Variant {
 id: string;
 name: string;
 body: string;
 industry: string | null;
 persona: string | null;
 status: string;
 weight: number;
 trials: number;
 connected: number;
 qualified: number;
 booked: number;
 promotedAt: string | null;
}

const STATUS_BADGE: Record<string, string> = {
 DRAFT: "bg-zinc-200 text-zinc-700",
 ACTIVE: "bg-emerald-100 text-emerald-700 ",
 PAUSED: "bg-amber-100 text-amber-700",
 WINNER: "bg-red-50 text-red-500",
 LOSER: "bg-red-100 text-red-700",
 ARCHIVED: "bg-zinc-100 text-zinc-500",
};

export default function PromptLabTab({ initial, canEdit }: { initial: Variant[]; canEdit: boolean }) {
 const router = useRouter();
 const [pending, start] = useTransition();
 const [name, setName] = useState("");
 const [body, setBody] = useState("");
 const [industry, setIndustry] = useState("");
 const [persona, setPersona] = useState("");
 const [weight, setWeight] = useState(0);
 const [error, setError] = useState<string | null>(null);

 function onAdd(e: React.FormEvent) {
 e.preventDefault();
 setError(null);
 start(async () => {
 try {
 await createPromptVariant({
 name: name.trim(),
 body: body.trim(),
 industry: industry.trim() || null,
 persona: persona.trim() || null,
 status: "DRAFT",
 weight,
 });
 setName(""); setBody(""); setIndustry(""); setPersona(""); setWeight(0);
 router.refresh();
 } catch (err) {
 setError((err as Error).message);
 }
 });
 }

 function bumpStatus(v: Variant, status: string) {
 start(async () => {
 await updatePromptVariant(v.id, { status });
 router.refresh();
 });
 }

 function rate(v: Variant): string {
 if (!v.trials) return "—";
 return `${((v.qualified / v.trials) * 100).toFixed(1)}%`;
 }

 // Group by (industry, persona).
 const buckets = new Map<string, Variant[]>();
 for (const v of initial) {
 const k = `${v.industry ?? "default"}|${v.persona ?? "default"}`;
 const arr = buckets.get(k) ?? [];
 arr.push(v);
 buckets.set(k, arr);
 }

 return (
 <div className="space-y-4">
 {!buckets.size ? (
 <div className="text-sm text-zinc-500">No variants yet — the AI uses Settings → System Prompt.</div>
 ) : (
 <div className="space-y-4">
 {Array.from(buckets.entries()).map(([k, vs]) => {
 const [ind, per] = k.split("|");
 return (
 <div key={k} className="rounded-lg border border-zinc-200 ">
 <div className="px-3 py-2 bg-zinc-50 text-xs">
 <span className="font-medium">Bucket:</span>{" "}
 industry=<span className="font-mono">{ind}</span>{" "}
 persona=<span className="font-mono">{per}</span>
 </div>
 <ul className="divide-y divide-zinc-200 ">
 {vs.map((v) => (
 <li key={v.id} className="px-3 py-3 text-sm">
 <div className="flex items-center justify-between gap-2">
 <div>
 <span className="font-medium">{v.name}</span>
 <span className={`ml-2 px-1.5 py-0.5 rounded text-xs ${STATUS_BADGE[v.status] ?? ""}`}>{v.status}</span>
 {v.weight > 0 && <span className="ml-2 text-xs text-zinc-500">w={v.weight}</span>}
 {v.promotedAt && <span className="ml-2 text-xs text-red-500">promoted {new Date(v.promotedAt).toLocaleDateString()}</span>}
 </div>
 <div className="text-xs text-zinc-500 flex gap-3">
 <span>trials {v.trials}</span>
 <span>conn {v.connected}</span>
 <span>qual {v.qualified}</span>
 <span>booked {v.booked}</span>
 <span className="font-medium text-zinc-700 ">rate {rate(v)}</span>
 </div>
 </div>
 <pre className="mt-1 text-xs text-zinc-500 whitespace-pre-wrap line-clamp-3">{v.body.slice(0, 300)}{v.body.length > 300 ? "…" : ""}</pre>
 {canEdit && <div className="mt-2 flex gap-2 text-xs">
 {v.status !== "ACTIVE" && (
 <Button onClick={() => bumpStatus(v, "ACTIVE")} disabled={pending} variant="outline" size="sm" className="border-emerald-400 text-emerald-600 hover:bg-emerald-50">Activate</Button>
 )}
 {v.status === "ACTIVE" && (
 <Button onClick={() => bumpStatus(v, "PAUSED")} disabled={pending} variant="outline" size="sm" className="border-amber-400 text-amber-600 hover:bg-amber-50">Pause</Button>
 )}
 {v.status !== "ARCHIVED" && (
 <Button onClick={() => bumpStatus(v, "ARCHIVED")} disabled={pending} variant="outline" size="sm">Archive</Button>
 )}
 <Button onClick={() => start(async () => { await deletePromptVariant(v.id); router.refresh(); })} disabled={pending} variant="link" size="sm" className="ml-auto h-auto p-0 text-red-500">Delete</Button>
 </div>}
 </li>
 ))}
 </ul>
 </div>
 );
 })}
 </div>
 )}

 {!canEdit && <p className="text-sm text-zinc-700">Only an admin can add or change variants.</p>}
 {canEdit && <form onSubmit={onAdd} className="rounded-lg border border-zinc-200 p-3 space-y-2">
 <div className="grid grid-cols-4 gap-2">
 <label className="text-sm col-span-2"><span>Variant name</span><input value={name} onChange={(e) => setName(e.target.value)} required placeholder="Friendly opener v1" className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1" /></label>
 <label className="text-sm"><span>Industry</span><input value={industry} onChange={(e) => setIndustry(e.target.value)} placeholder="saas (optional)" className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1" /></label>
 <label className="text-sm"><span>Persona</span><input value={persona} onChange={(e) => setPersona(e.target.value)} placeholder="cmo (optional)" className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1" /></label>
 </div>
 <label className="text-sm block"><span>System prompt body</span>
 <textarea value={body} onChange={(e) => setBody(e.target.value)} required rows={5} className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1 font-mono text-xs" placeholder="You are Alex from Callora..." />
 </label>
 <div className="flex items-end gap-2">
 <label className="text-sm"><span>Weight (0=auto/Thompson)</span><input type="number" value={weight} min={0} max={100} onChange={(e) => setWeight(Number(e.target.value))} className="mt-1 block w-32 rounded border border-zinc-300 bg-transparent px-2 py-1" /></label>
 <Button type="submit" disabled={pending} size="sm" className="ml-auto">
 {pending ? "Adding…" : "Add Variant"}
 </Button>
 </div>
 {error && <div className="text-xs text-red-500">{error}</div>}
 </form>}
 </div>
 );
}
