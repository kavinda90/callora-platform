"use client";

import { useActionState } from "react";
import { addDncAction } from "@/app/admin/actions";
import { Button } from "@/components/ui/button";

export function AddDncForm() {
  const [result, action, pending] = useActionState(addDncAction, null);

  return (
    <form action={action} className="bg-white rounded-xl p-4 space-y-3">
      <div className="text-sm font-semibold">Add DNC entry</div>
      <label className="block text-sm">
        <span className="block text-ink-500 mb-1">Phone</span>
        <input
          name="phoneE164"
          placeholder="+14155550100"
          required
          maxLength={64}
          className="bg-ink-50 border border-ink-200 rounded px-2 py-1 text-sm w-full"
        />
      </label>
      <label className="block text-sm">
        <span className="block text-ink-500 mb-1">Source</span>
        <input
          name="source"
          defaultValue="manual"
          placeholder="manual | ftc | complaint"
          maxLength={64}
          className="bg-ink-50 border border-ink-200 rounded px-2 py-1 text-sm w-full"
        />
      </label>
      <Button type="submit" disabled={pending}>
        Add to DNC
      </Button>
      {result && "explanation" in result && (
        <p role="alert" className="text-sm text-red-600">
          Not added: {result.explanation}
        </p>
      )}
      {result && "blocked" in result && (
        <p role="status" className="text-sm text-emerald-700">
          Blocked for all tenants, read as {result.blocked.join(" and ")}.
        </p>
      )}
    </form>
  );
}
