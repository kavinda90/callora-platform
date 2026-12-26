"use client";

import { startCalls, runFollowUps, cancelCampaign } from "@/app/actions/campaign";
import { useState } from "react";
import { useRouter, unstable_rethrow } from "next/navigation";
import toast from "react-hot-toast";
import { followUpMessage } from "@/lib/follow-up-message";
import { ConfirmationModal } from "./confirmation-modal";
import { Button } from "@/components/ui/button";
import { canStartWork } from "@/lib/campaignStatus";

interface CampaignControlsProps {
 campaignId: string;
 status: string;
 leadsCount: number;
 waitingCount: number;
 postponedCount: number;
 pendingFollowUps?: number;
}

export function CampaignControls({
 campaignId,
 status,
 leadsCount,
 waitingCount,
 postponedCount,
 pendingFollowUps = 0,
}: CampaignControlsProps) {
 const [loading, setLoading] = useState(false);
 const [isConfirmOpen, setIsConfirmOpen] = useState(false);
 const router = useRouter();

 async function executeStartCalls() {
 setLoading(true);
 try {
 const result = await startCalls(campaignId);
 if (result?.explanation) toast.error(result.explanation);
 else toast.success("Calls initiated.");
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

 const canAction = canStartWork(status);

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
