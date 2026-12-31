import Link from "next/link";
import { getPlanUsage } from "@/app/actions/usage";

const TEXT = {
  plan_limit:
    "Your plan's AI usage for this month is used up. New calls get no result for now. We catch up on recent ones when the new month starts or you choose a bigger plan, as far as the usage allows.",
  spend_cap_day:
    "Today's spending limit is reached. Calls and AI are paused until midnight UTC. After that, press Start in your campaigns.",
  spend_cap:
    "This month's spending limit is reached. Calls and AI are paused until the new month starts. After that, press Start in your campaigns.",
  trial: "Your trial's AI usage is used up. Choose a plan to go on.",
};

/** Without this, calls would go on without a result and nobody would know why (CAL-287). */
export default async function AiUsageBanner() {
  const stopped = (await getPlanUsage())?.stopped;
  if (!stopped) return null;
  return (
    <div role="status" className="flex flex-col items-center justify-center gap-2 border-b border-amber-500/40 bg-amber-500/15 px-4 py-2 text-sm text-amber-900 sm:flex-row">
      <span className="text-center sm:text-left">
        {TEXT[stopped]}
      </span>
      <Link
        href={stopped.startsWith("spend_cap") ? "/settings" : "/billing"}
        className="rounded-md bg-amber-500 px-3 py-1 text-xs font-semibold text-amber-950 hover:bg-amber-400"
      >
        See usage
      </Link>
    </div>
  );
}
