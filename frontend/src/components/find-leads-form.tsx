"use client";

import { useState, type FormEvent } from "react";
import { useRouter, unstable_rethrow } from "next/navigation";
import { Search } from "lucide-react";
import toast from "react-hot-toast";
import { findLeads } from "@/app/actions/campaign";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

// The same limits as campaign-service and lead-service.
const MAX_TEXT = 100;
const MAX_RESULTS = 20;

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function FindLeadsForm({ campaignId }: { campaignId: string }) {
  const [keyword, setKeyword] = useState("");
  const [location, setLocation] = useState("");
  const [maxResults, setMaxResults] = useState(String(MAX_RESULTS));
  const [searching, setSearching] = useState(false);
  const router = useRouter();

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (searching) return;
    setSearching(true);
    try {
      const result = await findLeads(campaignId, {
        keyword: keyword.trim(),
        location: location.trim(),
        maxResults: Number(maxResults),
      });
      if (result.explanation) {
        toast.error(result.explanation);
        return;
      }
      const created = result.created ?? 0;
      const skipped = result.skipped ?? 0;
      const skippedText = skipped
        ? ` Skipped ${count(skipped, "result")} without a number we can call, on your blacklist or already in your leads.`
        : "";
      if (created) toast.success(`Added ${count(created, "lead")}.${skippedText}`);
      else toast(`No new leads found.${skippedText}`);
      router.refresh();
    } catch (error) {
      unstable_rethrow(error);
      toast.error("The search didn't finish. Reload the page to check for new leads before you search again.");
    } finally {
      setSearching(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="bg-white border border-ink-200 rounded-xl p-5">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex-1 min-w-48 space-y-1.5">
          <Label htmlFor="lead-keyword">Business type</Label>
          <Input
            id="lead-keyword"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="e.g. dentists"
            maxLength={MAX_TEXT}
            pattern=".*\S.*"
            title="Enter a business type"
            required
          />
        </div>
        <div className="flex-1 min-w-48 space-y-1.5">
          <Label htmlFor="lead-location">Place</Label>
          <Input
            id="lead-location"
            value={location}
            onChange={(e) => setLocation(e.target.value)}
            placeholder="e.g. Austin, Texas"
            maxLength={MAX_TEXT}
            pattern=".*\S.*"
            title="Enter a place"
            required
          />
        </div>
        <div className="w-24 space-y-1.5">
          <Label htmlFor="lead-max">Up to</Label>
          <Input
            id="lead-max"
            type="number"
            value={maxResults}
            onChange={(e) => setMaxResults(e.target.value)}
            min={1}
            max={MAX_RESULTS}
            required
          />
        </div>
        <Button type="submit" disabled={searching}>
          <Search className="w-4 h-4" />
          {searching ? "Searching..." : "Find Leads"}
        </Button>
      </div>
      <p className="mt-2 text-xs text-ink-400">Each search counts towards your plan and spend limit.</p>
    </form>
  );
}
