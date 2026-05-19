"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";

interface Row {
  id: string;
  organizationId: string;
  orgName: string;
  callConcurrency: number;
  emailConcurrency: number;
  throttledUntil: string | null;
  throttledReason: string | null;
}

async function patchRow(orgId: string, body: { callConcurrency?: number; emailConcurrency?: number; clearThrottle?: boolean }) {
  const r = await fetch(`/api/platform/concurrency/${orgId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`http_${r.status}`);
  return r.json();
}

export default function ConcurrencyEditor({ initial }: { initial: Row[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function update(orgId: string, field: "callConcurrency" | "emailConcurrency", value: number) {
    setError(null);
    start(async () => {
      try {
        await patchRow(orgId, { [field]: value });
        router.refresh();
      } catch (err) { setError((err as Error).message); }
    });
  }
  function clear(orgId: string) {
    setError(null);
    start(async () => {
      try {
        await patchRow(orgId, { clearThrottle: true });
        router.refresh();
      } catch (err) { setError((err as Error).message); }
    });
  }

  return (
    <>
      {error && <div className="text-xs text-danger mb-2">{error}</div>}
      <div className="rounded-lg border border-ink-200 overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-ink-50 text-ink-500">
            <tr>
              <th className="text-left px-3 py-2 font-medium">Org</th>
              <th className="text-right px-3 py-2 font-medium">Call slots</th>
              <th className="text-right px-3 py-2 font-medium">Email slots</th>
              <th className="text-left px-3 py-2 font-medium">Throttle</th>
              <th className="text-left px-3 py-2 font-medium">Reason</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {initial.map((r) => {
              const throttled = r.throttledUntil && new Date(r.throttledUntil) > new Date();
              return (
                <tr key={r.id} className={`border-t border-ink-200 ${throttled ? "bg-amber-50" : ""}`}>
                  <td className="px-3 py-2">{r.orgName}<div className="text-[10px] font-mono text-ink-500">{r.organizationId}</div></td>
                  <td className="px-3 py-2 text-right">
                    <input type="number" defaultValue={r.callConcurrency} min={1} max={50}
                      onBlur={(e) => { const v = Number(e.target.value); if (v !== r.callConcurrency) update(r.organizationId, "callConcurrency", v); }}
                      disabled={pending}
                      className="w-16 text-right rounded border border-ink-300 bg-transparent px-2 py-1" />
                  </td>
                  <td className="px-3 py-2 text-right">
                    <input type="number" defaultValue={r.emailConcurrency} min={1} max={200}
                      onBlur={(e) => { const v = Number(e.target.value); if (v !== r.emailConcurrency) update(r.organizationId, "emailConcurrency", v); }}
                      disabled={pending}
                      className="w-16 text-right rounded border border-ink-300 bg-transparent px-2 py-1" />
                  </td>
                  <td className="px-3 py-2 text-xs">{throttled ? `until ${new Date(r.throttledUntil!).toLocaleString()}` : "—"}</td>
                  <td className="px-3 py-2 text-xs font-mono">{r.throttledReason ?? ""}</td>
                  <td className="px-3 py-2 text-right">
                    {throttled && <Button onClick={() => clear(r.organizationId)} disabled={pending} variant="link" size="sm" className="h-auto p-0">Clear</Button>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
