"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { saveGhlFieldMap } from "@/app/actions/ghl";

interface GhlField {
  id: string;
  name: string;
  dataType?: string;
}

const CALLORA_KEYS = [
  { key: "lead.score", label: "Lead score (0-100)" },
  { key: "lead.scoreReason", label: "Score reason (text)" },
  { key: "lead.industry", label: "Inferred industry" },
  { key: "lead.bestCallTime", label: "Best call time" },
  { key: "contact.tags", label: "Contact tags" },
];

interface Props {
  ghlFields: GhlField[];
  initial: Record<string, string>;
}

export default function CustomFieldMapEditor({ ghlFields, initial }: Props) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [map, setMap] = useState<Record<string, string>>(initial);
  const [error, setError] = useState<string | null>(null);

  function setField(ghlId: string, calloraKey: string) {
    setMap((m) => {
      const next = { ...m };
      if (calloraKey) next[ghlId] = calloraKey;
      else delete next[ghlId];
      return next;
    });
  }

  function save() {
    setError(null);
    start(async () => {
      try {
        await saveGhlFieldMap({ contactFields: map });
        router.refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  if (!ghlFields.length) {
    return <div className="text-xs text-zinc-500">No GHL custom fields found on this location. Create them in GHL first.</div>;
  }

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
            <tr>
              <th className="text-left px-3 py-2 font-medium">GHL custom field</th>
              <th className="text-left px-3 py-2 font-medium">Callora value to write</th>
            </tr>
          </thead>
          <tbody>
            {ghlFields.map((f) => (
              <tr key={f.id} className="border-t border-zinc-200 dark:border-zinc-800">
                <td className="px-3 py-2">
                  <span>{f.name}</span>
                  {f.dataType && <span className="ml-2 text-[10px] text-zinc-500">{f.dataType}</span>}
                </td>
                <td className="px-3 py-2">
                  <select
                    value={map[f.id] ?? ""}
                    onChange={(e) => setField(f.id, e.target.value)}
                    disabled={pending}
                    className="rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1 text-xs"
                  >
                    <option value="">— don&apos;t sync —</option>
                    {CALLORA_KEYS.map((c) => (
                      <option key={c.key} value={c.key}>{c.label}</option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex justify-end items-center gap-2">
        {error && <span className="text-xs text-red-500">{error}</span>}
        <button onClick={save} disabled={pending} className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
          {pending ? "Saving…" : "Save field map"}
        </button>
      </div>
    </div>
  );
}
