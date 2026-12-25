import { unstable_rethrow } from "next/navigation";
import Link from "next/link";
import { format } from "date-fns";
import { listCampaigns } from "@/app/actions/email-marketing";
import { formatPct, statusBadge } from "../_lib/format";

const TABS = [
 { label: "All", value: "" },
 { label: "Draft", value: "DRAFT" },
 { label: "Scheduled", value: "SCHEDULED" },
 { label: "Sending", value: "SENDING" },
 { label: "Sent", value: "SENT" },
 { label: "Paused", value: "PAUSED" },
];

export const dynamic = "force-dynamic";

export default async function CampaignsListPage({
 searchParams,
}: {
 searchParams: Promise<{ status?: string; cursor?: string }>;
}) {
 const sp = await searchParams;
 const status = sp.status || "";
 const cursor = sp.cursor || undefined;

 let res: any = { items: [], nextCursor: null };
 try {
 res = await listCampaigns({ status: status || undefined, cursor, limit: 50 });
 } catch (err) {
  unstable_rethrow(err);
 console.error("Campaigns list:", err);
 }
 const campaigns: any[] = res.items ?? [];
 const nextCursor: string | null = res.nextCursor ?? null;

 return (
 <div className="space-y-6">
 <div className="flex items-center justify-between">
 <div>
 <h1 className="text-2xl font-semibold text-ink-900 ">Email Campaigns</h1>
 <p className="mt-1 text-sm text-ink-500 ">All your email campaigns.</p>
 </div>
 <Link
 href="/email-marketing/campaigns/new"
 className="inline-flex items-center gap-1.5 rounded-lg bg-red-500 px-4 py-2 text-sm font-medium text-white hover:bg-red-600 transition-colors"
 >
 <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
 </svg>
 New Campaign
 </Link>
 </div>

 {/* Filter tabs */}
 <div className="flex items-center gap-1 border-b border-ink-200 overflow-x-auto">
 {TABS.map((t) => {
 const active = (status || "") === t.value;
 const href = t.value
 ? `/email-marketing/campaigns?status=${t.value}`
 : "/email-marketing/campaigns";
 return (
 <Link
 key={t.value || "all"}
 href={href}
 className={`px-3 py-2 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap ${
 active
 ? "border-red-500 text-red-500 "
 : "border-transparent text-ink-500 hover:text-ink-700 "
 }`}
 >
 {t.label}
 </Link>
 );
 })}
 </div>

 <div className="bg-white border border-ink-200 rounded-xl overflow-hidden">
 <table className="min-w-full divide-y divide-ink-100 ">
 <thead className="bg-ink-50 ">
 <tr>
 <Th>Name</Th>
 <Th>Status</Th>
 <Th>Recipients</Th>
 <Th>Sent</Th>
 <Th>Open rate</Th>
 <Th>Click rate</Th>
 <Th>Date</Th>
 <Th align="right">Actions</Th>
 </tr>
 </thead>
 <tbody className="divide-y divide-ink-100 ">
 {campaigns.length === 0 ? (
 <tr>
 <td colSpan={8} className="px-6 py-16 text-center text-sm text-ink-500 ">
 No campaigns found.
 </td>
 </tr>
 ) : (
 campaigns.map((c) => {
 const sent = Math.max(c.totalSent ?? 0, 1);
 const openRate = c.totalOpened ? (c.totalOpened ?? 0) / sent : 0;
 const clickRate = c.totalClicked ? (c.totalClicked ?? 0) / sent : 0;
 const dateLabel = c.sentAt
 ? `Sent ${format(new Date(c.sentAt), "MMM d")}`
 : c.scheduledAt
 ? `Scheduled ${format(new Date(c.scheduledAt), "MMM d")}`
 : `Created ${format(new Date(c.createdAt), "MMM d")}`;
 return (
 <tr key={c.id} className="hover:bg-ink-50 ">
 <td className="px-6 py-3">
 <Link
 href={`/email-marketing/campaigns/${c.id}`}
 className="text-sm font-medium text-ink-900 hover:text-red-600 "
 >
 {c.name}
 </Link>
 <p className="text-xs text-ink-500 mt-0.5 truncate max-w-md">
 {c.subject}
 </p>
 </td>
 <td className="px-6 py-3">
 <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ${statusBadge(c.status)}`}>
 {c.status}
 </span>
 </td>
 <td className="px-6 py-3 text-sm text-ink-700 ">
 {(c.totalRecipients ?? 0).toLocaleString()}
 </td>
 <td className="px-6 py-3 text-sm text-ink-700 ">
 {(c.totalSent ?? 0).toLocaleString()}
 </td>
 <td className="px-6 py-3 text-sm text-ink-700 ">
 {c.totalSent ? formatPct(openRate) : "—"}
 </td>
 <td className="px-6 py-3 text-sm text-ink-700 ">
 {c.totalSent ? formatPct(clickRate) : "—"}
 </td>
 <td className="px-6 py-3 text-sm text-ink-500 ">{dateLabel}</td>
 <td className="px-6 py-3 text-right">
 <Link
 href={`/email-marketing/campaigns/${c.id}`}
 className="text-sm font-medium text-red-500 hover:underline"
 >
 View
 </Link>
 </td>
 </tr>
 );
 })
 )}
 </tbody>
 </table>
 </div>

 {nextCursor && (
 <div className="flex justify-end">
 <Link
 href={`/email-marketing/campaigns?${
 status ? `status=${status}&` : ""
 }cursor=${nextCursor}`}
 className="inline-flex items-center gap-1.5 rounded-lg border border-ink-200 bg-white px-4 py-2 text-sm font-medium text-ink-700 hover:bg-ink-50 "
 >
 Load more
 </Link>
 </div>
 )}
 </div>
 );
}

function Th({ children, align }: { children: React.ReactNode; align?: "right" }) {
 return (
 <th
 className={`px-6 py-3 ${
 align === "right" ? "text-right" : "text-left"
 } text-xs font-semibold text-ink-500 uppercase tracking-wide`}
 >
 {children}
 </th>
 );
}
