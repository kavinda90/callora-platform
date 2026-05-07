"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { createColdDomain } from "@/app/actions/cold-email";

export default function NewDomainPage() {
  const router = useRouter();
  const [domain, setDomain] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const r = await createColdDomain({ domain: domain.trim().toLowerCase() });
      router.push(`/cold-email/domains/${r.domain.id}`);
    } catch (err) {
      setError((err as Error).message);
      setSubmitting(false);
    }
  }

  return (
    <div className="max-w-xl">
      <h1 className="text-2xl font-semibold">Register Sending Domain</h1>
      <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1 mb-6">
        Use a secondary domain you own (e.g. <code>get-yourbrand.com</code>). NEVER use your primary
        login/billing domain — cold sends can hurt that domain&apos;s reputation.
      </p>

      <form onSubmit={onSubmit} className="space-y-4">
        <label className="block">
          <span className="text-sm font-medium">Domain</span>
          <input
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
            placeholder="get-yourbrand.com"
            required
            className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-3 py-2 text-sm"
          />
        </label>

        {error && (
          <div className="rounded border border-red-300 bg-red-50 p-2 text-sm text-red-700 dark:border-red-800 dark:bg-red-500/10 dark:text-red-400">
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={submitting}
          className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {submitting ? "Registering…" : "Register"}
        </button>
      </form>
    </div>
  );
}
