"use client";
import Link from "next/link";
import { useState, useTransition, useEffect } from "react";
import { useRouter } from "next/navigation";
import {
  getChecklist,
  setSandboxMode,
  listTemplates,
  cloneTemplate,
} from "@/app/actions/onboarding-checklist";

interface Item { key: string; label: string; done: boolean; href?: string }
interface Checklist { sandboxMode: boolean; completed: number; total: number; items: Item[] }
interface Template { id: string; slug: string; name: string; description: string; industry: string | null }

export default function OnboardingChecklist() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [data, setData] = useState<Checklist | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [open, setOpen] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([getChecklist(), listTemplates()])
      .then(([c, t]) => {
        setData(c);
        setTemplates(t.items ?? []);
      })
      .catch((err) => setError((err as Error).message));
  }, []);

  if (error) return <div className="text-xs text-red-500">{error}</div>;
  if (!data) return null;
  if (data.completed === data.total) return null; // hide once everything is done

  function toggleSandbox(enabled: boolean) {
    start(async () => {
      await setSandboxMode(enabled);
      const c = await getChecklist();
      setData(c);
      router.refresh();
    });
  }

  function clone(slug: string) {
    start(async () => {
      try {
        const r = await cloneTemplate(slug);
        if (r?.campaignId) router.push(`/campaigns/${r.campaignId}`);
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  const pct = Math.round((data.completed / data.total) * 100);

  return (
    <div className="rounded-lg border border-indigo-200 dark:border-indigo-800/40 bg-indigo-50/50 dark:bg-indigo-500/5 p-4 mb-6">
      <div className="flex items-center justify-between cursor-pointer" onClick={() => setOpen((o) => !o)}>
        <div>
          <div className="text-sm font-semibold">Get started with Callora</div>
          <div className="text-xs text-zinc-500 mt-0.5">{data.completed} of {data.total} steps complete · {pct}%</div>
        </div>
        <div className="flex items-center gap-3">
          {data.sandboxMode && (
            <span className="text-xs px-2 py-0.5 rounded bg-amber-100 text-amber-700">SANDBOX MODE</span>
          )}
          <button className="text-xs text-indigo-600">{open ? "Hide" : "Show"}</button>
        </div>
      </div>
      <div className="w-full h-1 bg-indigo-100 dark:bg-indigo-900 rounded mt-3 overflow-hidden">
        <div className="h-full bg-indigo-500" style={{ width: `${pct}%` }} />
      </div>

      {open && (
        <div className="mt-4 space-y-4">
          <ul className="space-y-1.5">
            {data.items.map((i) => (
              <li key={i.key} className="text-sm flex items-center gap-2">
                <span className={`inline-block w-4 h-4 rounded border ${i.done ? "bg-emerald-500 border-emerald-500" : "border-zinc-400"}`}>
                  {i.done && <svg className="w-4 h-4 text-white" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M16.707 5.293a1 1 0 00-1.414 0L8 12.586 4.707 9.293a1 1 0 10-1.414 1.414l4 4a1 1 0 001.414 0l8-8a1 1 0 000-1.414z" clipRule="evenodd"/></svg>}
                </span>
                <span className={i.done ? "text-zinc-500 line-through" : ""}>{i.label}</span>
                {!i.done && i.href && (
                  <Link href={i.href} className="ml-auto text-xs text-indigo-600 hover:underline">Open →</Link>
                )}
                {i.key === "go_live" && data.sandboxMode && !i.done && (
                  <button onClick={() => toggleSandbox(false)} disabled={pending} className="ml-auto text-xs text-indigo-600 hover:underline">Switch to live →</button>
                )}
              </li>
            ))}
          </ul>

          {!!templates.length && data.items.find((i) => i.key === "first_campaign")?.done === false && (
            <div className="rounded-md border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 p-3">
              <div className="text-xs font-semibold mb-2">Or start from a template</div>
              <div className="grid grid-cols-3 gap-2">
                {templates.map((t) => (
                  <button
                    key={t.slug}
                    onClick={() => clone(t.slug)}
                    disabled={pending}
                    className="text-left rounded border border-zinc-200 dark:border-zinc-800 hover:border-indigo-400 p-2 text-xs disabled:opacity-50"
                  >
                    <div className="font-medium">{t.name}</div>
                    <div className="text-zinc-500 mt-1 line-clamp-2">{t.description}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {data.sandboxMode && (
            <p className="text-xs text-amber-700 dark:text-amber-500">
              Sandbox is on — calls won&apos;t actually dial and you won&apos;t be charged. Flip to live mode when you&apos;re ready.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
