"use client";

import { findLeads, startCalls, runFollowUps, cancelCampaign } from "@/app/actions/campaign";
import { useState } from "react";
import { useRouter, unstable_rethrow } from "next/navigation";
import toast from "react-hot-toast";
import { followUpMessage } from "@/lib/follow-up-message";
import { ConfirmationModal } from "./confirmation-modal";
import { Button } from "@/components/ui/button";

interface CampaignControlsProps {
 campaignId: string;
 status: string;
 leadsCount: number;
 waitingCount: number;
 postponedCount: number;
 campaignType?: string;
 pendingFollowUps?: number;
}

export function CampaignControls({
 campaignId,
 status,
 leadsCount,
 waitingCount,
 postponedCount,
 campaignType = "AI",
 pendingFollowUps = 0,
}: CampaignControlsProps) {
 const [loading, setLoading] = useState(false);
 const [limit, setLimit] = useState(20);
 const [isConfirmOpen, setIsConfirmOpen] = useState(false);
 const router = useRouter();

 async function handleFindLeads() {
 setLoading(true);
 try {
 const res = await findLeads(campaignId, limit);
 toast.success(`Found ${res.count || 0} leads.`);
 router.refresh();
 } catch (error: unknown) {
 unstable_rethrow(error);
 toast.error("Failed to find leads: " + (error instanceof Error ? error.message : "Unknown error"));
 } finally {
 setLoading(false);
 }
 }

 async function executeStartCalls() {
 setLoading(true);
 try {
 await startCalls(campaignId);
 toast.success("Calls initiated.");
 setIsConfirmOpen(false);
 router.refresh();
 } catch (error: unknown) {
 unstable_rethrow(error);
 toast.error("Failed to start calls: " + (error instanceof Error ? error.message : "Unknown error"));
 setIsConfirmOpen(false);
 } finally {
 setLoading(false);
 }
 }

 async function handleCancel() {
 setLoading(true);
 try {
 await cancelCampaign(campaignId);
 toast.success("Campaign cancelled.");
 router.refresh();
 } catch (error: unknown) {
 unstable_rethrow(error);
 toast.error("Cancel failed: " + (error instanceof Error ? error.message : "Unknown error"));
 } finally {
 setLoading(false);
 }
 }

 async function handleRunFollowUps() {
 setLoading(true);
 try {
 const res = await runFollowUps(campaignId);
 const message = followUpMessage(res);
 if (message.ok) toast.success(message.text);
 else toast.error(message.text);
 router.refresh();
 } catch (error: unknown) {
 unstable_rethrow(error);
 toast.error("Follow-ups failed: " + (error instanceof Error ? error.message : "Unknown error"));
 } finally {
 setLoading(false);
 }
 }

 const isScraping = status === "SCRAPING";
 const isCalling = status === "CALLING" || status === "RUNNING";

 if (isScraping) {
 return (
 <div className="inline-flex items-center gap-2 text-sm text-red-500 font-medium">
 <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
 <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
 <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
 </svg>
 Finding leads...
 </div>
 );
 }

 if (isCalling) {
 return (
 <div className="inline-flex items-center gap-3">
 <div className="inline-flex items-center gap-2 text-sm text-emerald-600 font-medium">
 <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
 <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
 <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
 </svg>
 Calling leads...
 </div>
 <Button
 onClick={handleCancel}
 disabled={loading}
 variant="outline"
 size="sm"
 >
 {loading ? "Cancelling..." : "Cancel"}
 </Button>
 </div>
 );
 }

 const canAction =
 status === "DRAFT" ||
 status === "READY" ||
 status === "FAILED" ||
 status === "COMPLETED" ||
 status === "PAUSED_QUOTA" ||
 status === "STOPPED" ||
 status === "CANCELLED";

 return (
 <>
 <ConfirmationModal
 isOpen={isConfirmOpen}
 onClose={() => setIsConfirmOpen(false)}
 onConfirm={executeStartCalls}
 title="Start Calls"
 message={
 waitingCount === 0
 ? "No leads are waiting for a call."
 : `This will call ${waitingCount} ${waitingCount === 1 ? "lead that is" : "leads that are"} waiting for a call. Proceed?`
 }
 confirmText="Start Calls"
 isLoading={loading}
 />

 <div className="flex items-center gap-2">
 {/* AI only: Find Leads */}
 {campaignType === "AI" && canAction && (
 <div className="flex items-center rounded-lg border border-ink-200 overflow-hidden bg-white ">
 <span className="px-2.5 py-2 text-xs text-ink-500 bg-ink-50 border-r border-ink-200 ">
 Limit
 </span>
 <input
 type="number"
 value={limit}
 onChange={(e) => setLimit(Number(e.target.value))}
 className="w-14 px-2 py-2 text-sm text-ink-900 bg-white focus:outline-none"
 min={1}
 max={100}
 />
 </div>
 )}

 {campaignType === "AI" && canAction && (
 <Button
 onClick={handleFindLeads}
 disabled={loading}
 variant="outline"
 >
 <svg className="w-4 h-4 text-ink-500 " fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
 </svg>
 {loading ? "Searching..." : leadsCount > 0 ? "Find More Leads" : "Find Leads"}
 </Button>
 )}

 {postponedCount > 0 && (
 <Button onClick={handleCancel} disabled={loading} variant="outline">
 {loading ? "Cancelling..." : "Cancel postponed calls"}
 </Button>
 )}

 {/* Start Calls — visible when leads exist */}
 {leadsCount > 0 && canAction && (
 <Button
 onClick={() => setIsConfirmOpen(true)}
 disabled={loading}
 >
 <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z" />
 </svg>
 Start Calls
 </Button>
 )}

 {/* Run Follow-Ups — visible when leads are due for retry or callback */}
 {pendingFollowUps > 0 && canAction && (
 <Button
 onClick={handleRunFollowUps}
 disabled={loading}
 className="bg-amber-600 hover:bg-amber-700"
 >
 <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
 </svg>
 Run Follow-Ups ({pendingFollowUps})
 </Button>
 )}
 </div>
 </>
 );
}
