import { unstable_rethrow } from "next/navigation";
import Link from "next/link";
import { fetchWithAuth } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Sparkles } from "lucide-react";

// Inlined replacement for the deprecated horizon-ui Widget. Same visual
// contract — circular icon chip + title + big number — restyled to use
// shadcn `Card` + landing-page tokens (ink, brand red).
function Widget({
 icon,
 title,
 subtitle,
}: {
 icon: React.ReactElement;
 title: string;
 subtitle: string;
}) {
 return (
 <Card extra="!flex-row flex items-center p-5">
 <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
 {icon}
 </div>
 <div className="ml-4 flex flex-col">
 <p className="text-sm font-medium text-muted-foreground">{title}</p>
 <h4 className="text-xl font-bold text-foreground">{subtitle}</h4>
 </div>
 </Card>
 );
}
import {
 MdCampaign,
 MdPeople,
 MdPhone,
 MdVerified,
 MdAdd,
 MdBarChart,
} from "react-icons/md";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import OnboardingChecklist from "@/components/OnboardingChecklist";

function timeAgo(date: string | Date) {
 const diff = Date.now() - new Date(date).getTime();
 const mins = Math.floor(diff / 60000);
 if (mins < 1) return "just now";
 if (mins < 60) return `${mins}m ago`;
 const hrs = Math.floor(mins / 60);
 if (hrs < 24) return `${hrs}h ago`;
 const days = Math.floor(hrs / 24);
 return `${days}d ago`;
}

const ACTIVITY_COLOR: Record<string, string> = {
 COMPLETED: "bg-emerald-50 text-emerald-600",
 NO_ANSWER: "bg-amber-50 text-amber-600",
 VOICEMAIL: "bg-red-50 text-red-500",
 FAILED: "bg-red-100 text-red-600",
 RUNNING: "bg-red-50 text-red-500",
 DRAFT: "bg-ink-100 text-ink-700",
};

export default async function DashboardPage() {
 const session = await getServerSession(authOptions);
 let stats: any = null;
 let activity: any[] = [];

 try {
 [stats, activity] = await Promise.all([
 fetchWithAuth("/stats"),
 fetchWithAuth("/stats/activity").catch((err) => {
   unstable_rethrow(err);
   return [];
 }),
 ]);
 } catch (error) {
  unstable_rethrow(error);
 console.error("Dashboard Fetch Error:", error);
 return (
 <div className="p-6">
 <Card extra="p-5">
 <p className="text-red-500">
 Failed to load dashboard data. Please refresh the page.
 </p>
 </Card>
 </div>
 );
 }

 if (!stats) return null;

 const isBrandNew =
 (stats.campaignCount || 0) === 0 && (stats.leadCount || 0) === 0;

 return (
 <div>
 <OnboardingChecklist isAdmin={session?.user?.role === "ADMIN"} />
 {isBrandNew ? (
 <div className="mt-3 rounded-2xl border border-dashed border-ink-200 bg-white px-6 py-12 text-center">
 <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-red-50 text-red-500">
 <Sparkles className="h-6 w-6" />
 </div>
 <h2 className="font-sans text-lg font-semibold text-ink-900">
 Let&apos;s get your first calls out
 </h2>
 <p className="mx-auto mt-2 max-w-[40ch] text-sm text-ink-500">
 Create a campaign and the AI will start qualifying leads for you.
 </p>
 <Button asChild className="mt-5">
 <Link href="/campaigns/new">Start your first campaign</Link>
 </Button>
 </div>
 ) : null}
 <div className="mt-3 grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-4">
 <Widget
 icon={<MdCampaign className="h-7 w-7" />}
 title="Campaigns"
 subtitle={String(stats.campaignCount || 0)}
 />
 <Widget
 icon={<MdPeople className="h-6 w-6" />}
 title="Total Leads"
 subtitle={String(stats.leadCount || 0)}
 />
 <Widget
 icon={<MdPhone className="h-7 w-7" />}
 title="Calls Made"
 subtitle={String(stats.callCount || 0)}
 />
 <Widget
 icon={<MdVerified className="h-6 w-6" />}
 title="Qualified"
 subtitle={String(stats.qualifiedCount || 0)}
 />
 </div>

 <div className="mt-5 grid grid-cols-1 gap-5 md:grid-cols-3">
 <Link
 href="/campaigns/new"
 className="flex items-center gap-3 rounded-[20px] bg-gradient-to-r from-brandLinear to-brand-500 px-5 py-4 text-white shadow-3xl shadow-shadow-500 transition-all hover:from-brand-500 hover:to-brand-600 "
 >
 <div className="flex h-10 w-10 items-center justify-center rounded-full bg-white/20">
 <MdAdd className="h-5 w-5" />
 </div>
 <span className="font-bold">New Campaign</span>
 </Link>
 <Link
 href="/demo"
 className="flex items-center gap-3 rounded-[20px] bg-white px-5 py-4 shadow-3xl shadow-shadow-500 transition-all hover:bg-lightPrimary "
 >
 <div className="flex h-10 w-10 items-center justify-center rounded-full bg-lightPrimary text-red-500 ">
 <MdPhone className="h-5 w-5" />
 </div>
 <span className="font-bold text-ink-900 ">
 Try Demo Call
 </span>
 </Link>
 <Link
 href="/analytics"
 className="flex items-center gap-3 rounded-[20px] bg-white px-5 py-4 shadow-3xl shadow-shadow-500 transition-all hover:bg-lightPrimary "
 >
 <div className="flex h-10 w-10 items-center justify-center rounded-full bg-lightPrimary text-red-500 ">
 <MdBarChart className="h-5 w-5" />
 </div>
 <span className="font-bold text-ink-900 ">
 View Analytics
 </span>
 </Link>
 </div>

 <div className="mt-5">
 <Card extra="p-6">
 <div className="mb-4 flex items-center justify-between">
 <h3 className="text-xl font-bold text-ink-900 ">
 Recent Activity
 </h3>
 <Link
 href="/analytics"
 className="text-sm font-medium text-red-500 hover:text-red-600 "
 >
 View all
 </Link>
 </div>

 {activity.length === 0 ? (
 <div className="flex flex-col items-center justify-center py-12 text-center">
 <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-lightPrimary ">
 <MdCampaign className="h-6 w-6 text-ink-700 " />
 </div>
 <p className="text-sm font-medium text-ink-700">
 No activity yet
 </p>
 <p className="mb-4 mt-1 text-xs text-ink-700">
 Run your first campaign to see activity here.
 </p>
 <Link
 href="/campaigns/new"
 className="text-sm font-bold text-red-500 hover:text-red-600 "
 >
 Create a campaign →
 </Link>
 </div>
 ) : (
 <div className="divide-y divide-ink-200 ">
 {activity.map((event: any, i: number) => (
 <div
 key={i}
 className="flex items-center gap-3 py-3 transition-colors"
 >
 <div
 className={
 "flex h-10 w-10 items-center justify-center rounded-full " +
 (ACTIVITY_COLOR[event.status] ||
 "bg-ink-100 text-ink-700")
 }
 >
 {event.type === "campaign" ? (
 <MdCampaign className="h-5 w-5" />
 ) : (
 <MdPhone className="h-5 w-5" />
 )}
 </div>
 <div className="min-w-0 flex-1">
 <p className="truncate text-sm font-bold text-ink-900 ">
 {event.title}
 </p>
 {event.subtitle ? (
 <p className="truncate text-xs text-ink-700">
 {event.subtitle}
 </p>
 ) : null}
 </div>
 <span className="flex-shrink-0 text-xs text-ink-700">
 {timeAgo(event.timestamp)}
 </span>
 </div>
 ))}
 </div>
 )}
 </Card>
 </div>
 </div>
 );
}
