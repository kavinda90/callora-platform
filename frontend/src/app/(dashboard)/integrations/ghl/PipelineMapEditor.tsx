"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { saveGhlFieldMap } from "@/app/actions/ghl";

interface Pipeline {
  id: string;
  name: string;
  stages: Array<{ id: string; name: string; position: number }>;
}

const CALLORA_STAGES = ["PROSPECT", "QUALIFIED", "PROPOSAL", "NEGOTIATION", "WON", "LOST"];

interface Props {
  pipelines: Pipeline[];
  defaultPipelineId: string | null;
  stageMap: Record<string, string>;
  reverseStageMap: Record<string, string>;
}

export default function PipelineMapEditor({ pipelines, defaultPipelineId, stageMap, reverseStageMap }: Props) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [pipelineId, setPipelineId] = useState<string>(defaultPipelineId ?? "");
  const [map, setMap] = useState<Record<string, string>>(stageMap);
  const [error, setError] = useState<string | null>(null);

  const pipeline = pipelines.find((p) => p.id === pipelineId);

  function setStage(callora: string, ghlStageId: string) {
    setMap((m) => ({ ...m, [callora]: ghlStageId }));
  }

  function save() {
    setError(null);
    start(async () => {
      try {
        const reverse: Record<string, string> = {};
        for (const [k, v] of Object.entries(map)) {
          if (v) reverse[v] = k;
        }
        await saveGhlFieldMap({
          defaultPipelineId: pipelineId || null,
          stageMap: map,
          reverseStageMap: reverse,
        });
        router.refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  if (!pipelines.length) {
    return <div className="text-xs text-zinc-500">No GHL pipelines returned for this location.</div>;
  }

  return (
    <div className="space-y-3">
      <label className="text-sm block">
        <span>Default GHL pipeline (used when pushing Callora deals)</span>
        <select
          value={pipelineId}
          onChange={(e) => { setPipelineId(e.target.value); setMap({}); }}
          disabled={pending}
          className="mt-1 block rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1 text-sm"
        >
          <option value="">— none —</option>
          {pipelines.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
      </label>

      {pipeline && (
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
              <tr>
                <th className="text-left px-3 py-2 font-medium">Callora stage</th>
                <th className="text-left px-3 py-2 font-medium">GHL stage</th>
              </tr>
            </thead>
            <tbody>
              {CALLORA_STAGES.map((cs) => (
                <tr key={cs} className="border-t border-zinc-200 dark:border-zinc-800">
                  <td className="px-3 py-2 font-mono text-xs">{cs}</td>
                  <td className="px-3 py-2">
                    <select
                      value={map[cs] ?? ""}
                      onChange={(e) => setStage(cs, e.target.value)}
                      disabled={pending}
                      className="rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1 text-xs"
                    >
                      <option value="">— skip —</option>
                      {pipeline.stages.map((st) => (
                        <option key={st.id} value={st.id}>{st.name}</option>
                      ))}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="flex justify-end gap-2 items-center">
        {error && <div className="text-xs text-red-500">{error}</div>}
        <button onClick={save} disabled={pending} className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
          {pending ? "Saving…" : "Save mapping"}
        </button>
      </div>
    </div>
  );
}
