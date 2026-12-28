import { unstable_rethrow } from "next/navigation";
import Link from "next/link";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { endSessionIfDead } from "@/lib/deadSession";

const API = process.env.API_URL || "http://localhost:4000/api";

/**
 * Shown above the dashboard for orgs in TRIAL status: when the trial ends, and
 * where to choose a plan (CAL-076).
 */
export default async function TrialBanner() {
 const session: any = await getServerSession(authOptions);
 if (!session?.user?.accessToken) return null;

 let me: any = null;
 try {
 const res = await fetch(`${API}/auth/me`, {
 headers: { Authorization: `Bearer ${session.user.accessToken}` },
 cache: "no-store",
 });
 await endSessionIfDead(res);
 if (!res.ok) return null;
 me = await res.json();
 } catch (err) {
  unstable_rethrow(err);
 return null;
 }

 const status = me?.organization?.status;
 if (status !== "TRIAL") return null;
 const end = new Date(me.organization.subscription?.trialEndsAt ?? NaN);
 const date = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
 const when = Number.isNaN(end.getTime()) ? "You're on a free trial." : `Your free trial ends on ${date.format(end)}.`;

 return (
 <div className="flex flex-col items-center justify-center gap-2 border-b border-amber-500/40 bg-amber-500/15 px-4 py-2 text-sm text-amber-900 sm:flex-row">
 <span className="text-center sm:text-left">
 {when} Choose a plan to go on after it.
 </span>
 <Link
 href="/billing"
 className="rounded-md bg-amber-500 px-3 py-1 text-xs font-semibold text-amber-950 hover:bg-amber-400"
 >
 Choose a plan
 </Link>
 </div>
 );
}
