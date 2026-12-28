"use client";

import { unstable_rethrow } from "next/navigation";
import { useState, useTransition } from "react";
import {
 PublicApiKey,
 createPublicApiKey,
 revokePublicApiKey,
} from "@/app/actions/api-keys";
import { Button } from "@/components/ui/button";

const SCOPES = ["read", "write", "webhook"];

export default function ApiKeysClient({
 initial,
 error,
}: {
 initial: PublicApiKey[];
 error: string | null;
}) {
 const [keys, setKeys] = useState<PublicApiKey[]>(initial);
 const [showCreate, setShowCreate] = useState(false);
 const [name, setName] = useState("");
 const [scopes, setScopes] = useState<string[]>(["read"]);
 const [revealed, setRevealed] = useState<string | null>(null);
 const [problem, setProblem] = useState<string | null>(null);
 const [busy, startTransition] = useTransition();

 function toggleScope(s: string) {
 setScopes((cur) => (cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s]));
 }

 async function onCreate(e: React.FormEvent) {
 e.preventDefault();
 if (!name || scopes.length === 0) return;
 setProblem(null);
 startTransition(async () => {
 try {
 const answer = await createPublicApiKey({ name, scopes });
 if ("error" in answer) {
 setProblem(answer.error);
 return;
 }
 const { created } = answer;
 setKeys((arr) => [created, ...arr]);
 setRevealed(created.key);
 setName("");
 setScopes(["read"]);
 setShowCreate(false);
 } catch (err) {
 unstable_rethrow(err);
 setProblem("The key couldn't be created. Please try again.");
 }
 });
 }

 async function onRevoke(id: string) {
 if (!confirm("Revoke this key? Existing integrations will stop working immediately.")) return;
 setProblem(null);
 startTransition(async () => {
 try {
 const answer = await revokePublicApiKey(id);
 if (answer.error) {
 setProblem(answer.error);
 return;
 }
 } catch (err) {
 unstable_rethrow(err);
 setProblem("The key couldn't be revoked, so it may still work. Please try again.");
 return;
 }
 setKeys((arr) => arr.map((k) => (k.id === id ? { ...k, revokedAt: new Date().toISOString() } : k)));
 });
 }

 return (
 <div className="space-y-6 p-6">
 <div className="flex items-center justify-between">
 <div>
 <h1 className="text-2xl font-bold text-ink-900 ">API Keys</h1>
 <p className="text-sm text-ink-500">
 Bearer tokens for programmatic access to /api/v1/*.
 </p>
 </div>
 <Button onClick={() => setShowCreate((s) => !s)}>
 {showCreate ? "Cancel" : "New API Key"}
 </Button>
 </div>

 {problem && <div role="alert" className="rounded-xl bg-red-100 px-4 py-3 text-sm text-red-700">{problem}</div>}
 {error && <div className="rounded-xl bg-red-100 px-4 py-3 text-sm text-red-700">{error}</div>}

 {revealed && (
 <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm">
 <p className="font-semibold text-amber-900">
 Save this key now — we will not show it again.
 </p>
 <pre className="mt-2 overflow-x-auto rounded bg-white p-3 font-mono text-xs">{revealed}</pre>
 <Button
 variant="secondary"
 size="sm"
 className="mt-2"
 onClick={() => navigator.clipboard.writeText(revealed)}
 >
 Copy
 </Button>
 <Button
 variant="secondary"
 size="sm"
 className="ml-2 mt-2"
 onClick={() => setRevealed(null)}
 >
 I&apos;ve saved it
 </Button>
 </div>
 )}

 {showCreate && (
 <form onSubmit={onCreate} className="space-y-4 rounded-xl border bg-white p-4 ">
 <div>
 <label className="mb-1 block text-sm font-medium">Name</label>
 <input
 required
 value={name}
 onChange={(e) => setName(e.target.value)}
 className="h-10 w-full rounded border px-3 text-sm"
 placeholder="Zapier production"
 />
 </div>
 <div>
 <label className="mb-1 block text-sm font-medium">Scopes</label>
 <div className="flex gap-3">
 {SCOPES.map((s) => (
 <label key={s} className="flex items-center gap-1 text-sm">
 <input
 type="checkbox"
 checked={scopes.includes(s)}
 onChange={() => toggleScope(s)}
 />
 {s}
 </label>
 ))}
 </div>
 </div>
 <Button type="submit" disabled={busy}>
 Create
 </Button>
 </form>
 )}

 <div className="overflow-hidden rounded-xl border bg-white ">
 <table className="min-w-full text-sm">
 <thead className="bg-ink-50 ">
 <tr>
 <th className="p-3 text-left">Name</th>
 <th className="p-3 text-left">Key</th>
 <th className="p-3 text-left">Scopes</th>
 <th className="p-3 text-left">Last used</th>
 <th className="p-3 text-left">Status</th>
 <th className="p-3 text-right">Actions</th>
 </tr>
 </thead>
 <tbody>
 {keys.length === 0 && (
 <tr>
 <td colSpan={6} className="p-6 text-center text-ink-400">
 No API keys yet.
 </td>
 </tr>
 )}
 {keys.map((k) => (
 <tr key={k.id} className="border-t">
 <td className="p-3">{k.name}</td>
 <td className="p-3 font-mono text-xs">{k.maskedKey}</td>
 <td className="p-3">{k.scopes.join(", ")}</td>
 <td className="p-3 text-xs text-ink-500">
 {k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : "Never"}
 </td>
 <td className="p-3">
 {k.revokedAt ? (
 <span className="text-red-600">Revoked</span>
 ) : (
 <span className="text-emerald-700">Active</span>
 )}
 </td>
 <td className="p-3 text-right">
 {!k.revokedAt && (
 <Button variant="link" size="sm" className="text-red-600" onClick={() => onRevoke(k.id)}>
 Revoke
 </Button>
 )}
 </td>
 </tr>
 ))}
 </tbody>
 </table>
 </div>
 </div>
 );
}
