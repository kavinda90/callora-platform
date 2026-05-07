"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createAvailability, deleteAvailability } from "@/app/actions/call-config";

export default function AvailabilityTab({ initial }: { initial: any[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [weekday, setWeekday] = useState(1);
  const [startTime, setStartTime] = useState("09:00");
  const [endTime, setEndTime] = useState("17:00");
  const [slotMinutes, setSlotMinutes] = useState(30);
  const [tz, setTz] = useState("America/New_York");
  const [error, setError] = useState<string | null>(null);

  function onAdd(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    start(async () => {
      try {
        await createAvailability({
          weekday,
          startTime,
          endTime,
          slotMinutes,
          timezone: tz,
        });
        router.refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  return (
    <div className="space-y-3">
      {!initial.length ? (
        <div className="text-sm text-zinc-500">No rules yet — the AI cannot book meetings until you add at least one.</div>
      ) : (
        <ul className="rounded-lg border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800">
          {initial.map((r) => (
            <li key={r.id} className="px-3 py-2 text-sm flex items-center justify-between">
              <div>
                <span className="font-mono">D{r.weekday} {r.startTime}–{r.endTime}</span>
                <span className="text-xs text-zinc-500 ml-2">
                  {r.slotMinutes}-min slots · {r.timezone}
                </span>
              </div>
              <button
                onClick={() => start(async () => { await deleteAvailability(r.id); router.refresh(); })}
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
        <label className="text-sm">
          <span>Weekday</span>
          <select value={weekday} onChange={(e) => setWeekday(Number(e.target.value))} className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1">
            {[1,2,3,4,5,6,7].map((d) => <option key={d} value={d}>{["Mon","Tue","Wed","Thu","Fri","Sat","Sun"][d-1]}</option>)}
          </select>
        </label>
        <label className="text-sm"><span>Start</span><input value={startTime} onChange={(e) => setStartTime(e.target.value)} placeholder="HH:MM" className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1 font-mono" /></label>
        <label className="text-sm"><span>End</span><input value={endTime} onChange={(e) => setEndTime(e.target.value)} placeholder="HH:MM" className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1 font-mono" /></label>
        <label className="text-sm"><span>Slot (min)</span><input type="number" min={5} max={240} value={slotMinutes} onChange={(e) => setSlotMinutes(Number(e.target.value))} className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1" /></label>
        <label className="text-sm col-span-1"><span>Timezone</span><input value={tz} onChange={(e) => setTz(e.target.value)} className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1 font-mono text-xs" /></label>
        <button type="submit" disabled={pending} className="col-span-5 text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 mt-2">
          {pending ? "Adding…" : "Add Rule"}
        </button>
        {error && <div className="col-span-5 text-xs text-red-500">{error}</div>}
      </form>
    </div>
  );
}
