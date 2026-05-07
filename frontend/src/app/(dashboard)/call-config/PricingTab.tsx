"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createPricing, deletePricing } from "@/app/actions/call-config";

export default function PricingTab({ initial }: { initial: any[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [sku, setSku] = useState("");
  const [name, setName] = useState("");
  const [priceCents, setPriceCents] = useState(0);
  const [tags, setTags] = useState("");
  const [error, setError] = useState<string | null>(null);

  function onAdd(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    start(async () => {
      try {
        await createPricing({
          sku: sku.trim(),
          name: name.trim(),
          priceCents,
          tags: tags.split(",").map((t) => t.trim()).filter(Boolean),
        });
        setSku(""); setName(""); setPriceCents(0); setTags("");
        router.refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  return (
    <div className="space-y-3">
      {!initial.length ? (
        <div className="text-sm text-zinc-500">No pricing items — the AI will say &quot;a rep will follow up&quot; if asked for a quote.</div>
      ) : (
        <ul className="rounded-lg border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800">
          {initial.map((p) => (
            <li key={p.id} className="px-3 py-2 text-sm flex items-center justify-between">
              <div>
                <span className="font-mono text-xs">{p.sku}</span>
                <span className="ml-2 font-medium">{p.name}</span>
                <span className="ml-2 text-zinc-500">${(p.priceCents / 100).toFixed(2)} {p.currency}</span>
                {p.tags?.length > 0 && <span className="ml-2 text-xs text-zinc-500">[{p.tags.join(", ")}]</span>}
              </div>
              <button
                onClick={() => start(async () => { await deletePricing(p.id); router.refresh(); })}
                disabled={pending}
                className="text-xs text-red-500 hover:underline"
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={onAdd} className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 grid grid-cols-5 gap-2 items-end">
        <label className="text-sm"><span>SKU</span><input value={sku} onChange={(e) => setSku(e.target.value)} required className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1 font-mono" /></label>
        <label className="text-sm col-span-2"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} required className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1" /></label>
        <label className="text-sm"><span>Price (cents)</span><input type="number" min={0} value={priceCents} onChange={(e) => setPriceCents(Number(e.target.value))} required className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1" /></label>
        <label className="text-sm"><span>Tags (comma)</span><input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="starter,monthly" className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1 text-xs" /></label>
        <button type="submit" disabled={pending} className="col-span-5 text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 mt-2">
          {pending ? "Adding…" : "Add Item"}
        </button>
        {error && <div className="col-span-5 text-xs text-red-500">{error}</div>}
      </form>
    </div>
  );
}
